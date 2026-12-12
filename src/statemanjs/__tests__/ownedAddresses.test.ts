/** @jest-environment node */
import { createState } from "../index";

describe("owned state addresses", () => {
    test("reads a live location and publishes committed scalar values with no observer receiver", () => {
        const store = createState({
            rows: [
                { qty: 1, label: "first" },
                { qty: 10, label: "second" },
            ],
        });
        const first = store.at("rows", 0, "qty");
        const object = store.at("rows", "0");
        const objectChange = vi.fn();
        const history: (number | undefined)[] = [];
        const reads: (number | undefined)[] = [];
        const original = store.live().rows[0];
        const held = store.get("rows", "0");
        const stopObject = object.subscribe(objectChange);
        const stop = first.subscribe(function (this: unknown, value) {
            expect(this).toBeUndefined();
            history.push(value);
            reads.push(store.get("rows", 0, "qty"));
            // A subscriber write commits at once; the empty update changes nothing.
            expect(store.update(() => {})).toBe(false);
        });

        const marker = new Error("rollback");
        expect(() =>
            store.update((draft) => {
                draft.rows[0].qty++;
                expect(store.get("rows", 0, "qty")).toBe(1);
                throw marker;
            }),
        ).toThrow(marker);
        expect(store.get("rows", 0, "qty")).toBe(1);
        expect(history).toEqual([]);

        store.update((draft) => {
            draft.rows[0].qty = 2;
            draft.rows[0].qty = 3;
        });
        store.update((draft) => {
            draft.rows[0].label = "changed";
        });
        expect(store.live().rows[0]).toBe(original);
        expect(store.get("rows", "0")!.label).toBe("changed");
        expect(held!.label).toBe("first");
        expect(objectChange).not.toHaveBeenCalled();
        expect(() => {
            // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
            original!.qty = 5;
        }).toThrow(/read-only/);
        store.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
        });
        expect(history).toEqual([3, 10]);
        expect(reads).toEqual(history);
        expect(objectChange.mock.calls[0][0]).toBe(store.get("rows", 0));
        expect(store.live().rows[1]).toBe(original);
        stop();
        stopObject();
        expect(store.getActiveSubscribersCount()).toBe(0);
    });

    test("indexing an ancestor keeps its child's subscriptions bound across moves", () => {
        const store = createState({
            queue: { count: 0, file: { sent: 0 } },
            other: { sent: 9 },
        });
        const progress = store.at("queue", "file", "sent");
        const count = store.at("queue", "count");
        const other = store.at("other", "sent");
        const seen: string[] = [];
        const stop = progress.subscribe((value) => seen.push("file " + value));
        count.subscribe((value) => seen.push("count " + value));
        progress.set(1);
        count.set(1);
        progress.set(2);
        // A newly subscribed path can end on either an indexed or a cold owner.
        other.subscribe((value) => seen.push("other " + value));
        store.update((draft) => {
            draft.queue.file = draft.other;
        });
        other.set(10);
        stop();
        other.set(11);
        expect(seen).toEqual([
            "file 1",
            "count 1",
            "file 2",
            "file 9",
            "file 10",
            "other 10",
            "other 11",
        ]);
    });

    test("rebinds shared and missing paths after changes, deletion and root replacement", () => {
        const shared = { qty: 1 };
        const store = createState<{
            left?: { qty: number };
            right: { qty: number };
        }>({ left: shared, right: shared });
        const left = store.at("left", "qty");
        const right = store.at("right", "qty");
        const calls: unknown[] = [];
        left.subscribe((value) => calls.push(["left", value]));
        right.subscribe((value) => calls.push(["right", value]));
        store.update((draft) => {
            draft.right.qty = 2;
        });
        store.update((draft) => {
            delete draft.left;
        });
        store.update((draft) => {
            draft.right.qty = 3;
        });
        store.set({ left: { qty: 7 }, right: { qty: 3 } });
        store.update((draft) => {
            draft.right.qty = 4;
        });
        expect(calls).toEqual([
            ["left", 2],
            ["right", 2],
            ["left", undefined],
            ["right", 3],
            ["left", 7],
            ["right", 4],
        ]);
        store.unsubscribeAll();
        store.update((draft) => {
            draft.left!.qty = 8;
        });
        expect(store.get("left", "qty")).toBe(8);
        expect(calls).toHaveLength(6);
    });

    test("supports exact symbols, dotted own keys and sparse indexes", () => {
        const key = Symbol("id");
        const values = new Array<number>(4);
        values[3] = 7;
        const store = createState({ "a.b": { [key]: values } });
        const sparse = store.at("a.b", key, 2);
        const missing = vi.fn();
        sparse.subscribe(missing);
        store.update((draft) => {
            draft["a.b"][key][2] = 8;
        });
        expect(store.get("a.b", key, "length")).toBe(4);
        expect(store.get("a.b", key, 2)).toBe(8);
        expect(missing).toHaveBeenCalledWith(8);
        store.update((draft) => {
            draft["a.b"][key].length = 2;
        });
        expect(missing.mock.calls).toEqual([[8], [undefined]]);
        expect(store.get("a.b", "__proto__")).toBeUndefined();
    });

    test("observes Map keys, Set membership and byte slots across shared storage", () => {
        const key = { id: 1 };
        const bytes = new Uint8Array([1, 2, 3]);
        const store = createState({
            key,
            bytes,
            alias: new DataView(bytes.buffer, 1),
            items: new Map([[key, { qty: 2 }]]),
            selected: new Set([key]),
        });
        const keyToken = { key: store.live().key };
        const item = store.at("items", keyToken, "qty");
        const selected = store.at("selected", keyToken);
        const byte = store.at("bytes", 1);
        const size = store.at("items", "size");
        const seen = [vi.fn(), vi.fn(), vi.fn(), vi.fn()];
        item.subscribe(seen[0]);
        selected.subscribe(seen[1]);
        byte.subscribe(seen[2]);
        size.subscribe(seen[3]);
        store.update((draft) => {
            draft.items.get(draft.key)!.qty++;
            draft.alias.setUint8(0, 9);
            draft.selected.delete(draft.key);
        });
        expect(seen.map((spy) => spy.mock.calls)).toEqual([
            [[3]],
            [[false]],
            [[9]],
            [],
        ]);
        store.update((draft) => {
            draft.items.delete(draft.key);
        });
        expect(seen[0]).toHaveBeenLastCalledWith(undefined);
        expect(seen[3]).toHaveBeenLastCalledWith(0);
        expect(store.get("bytes", "buffer", "byteLength")).toBe(3);
        store.update((draft) => {
            expect(() => store.at("items", { key: draft.key })).toThrow(
                /live collection key/,
            );
        });
    });

    test("batches changes to their last value and removes unsubscribed observers", async () => {
        const store = createState({ qty: 0 }, { batch: true });
        const qty = store.at("qty");
        const records: (number | undefined)[] = [];
        const removed = vi.fn();
        qty.subscribe((value) => {
            records.push(value);
            // A subscriber write commits at once; the empty update changes nothing.
            expect(store.update(() => {})).toBe(false);
        });
        const stop = qty.subscribe(removed);
        store.update((draft) => {
            draft.qty = 1;
        });
        store.update((draft) => {
            draft.qty = 0;
        });
        await Promise.resolve();
        expect(records).toEqual([]);
        store.update((draft) => {
            draft.qty = 2;
        });
        store.update((draft) => {
            draft.qty = 3;
        });
        stop();
        expect(store.get("qty")).toBe(3);
        expect(records).toEqual([]);
        await Promise.resolve();
        expect(records).toEqual([3]);
        expect(removed).not.toHaveBeenCalled();
    });

    test("follows a cyclic address through an unchanged first edge", () => {
        type Root = {
            extra: { qty: number };
            control: number;
            self?: Root;
            links?: Map<string, Root>;
        };
        const input: Root = { extra: { qty: 0 }, control: 0 };
        input.self = input;
        input.links = new Map([["root", input]]);
        const store = createState(input);
        const direct = store.at("self", "extra", "qty");
        const nested = store.at("links", { key: "root" }, "extra", "qty");
        const delivered: [string, number | undefined][] = [];
        const previous = Object.getOwnPropertyDescriptor(
            Object.prototype,
            "revisitsRoot",
        );
        let inheritedWrites = 0;
        Object.defineProperty(Object.prototype, "revisitsRoot", {
            configurable: true,
            set() {
                inheritedWrites++;
            },
        });

        try {
            direct.subscribe((qty) => delivered.push(["direct", qty]));
            nested.subscribe((qty) => delivered.push(["map", qty]));
            expect(store.at("control").set(1)).toBe(true);
            const initial = store.get();

            store.update((draft) => {
                draft.extra = { qty: 7 };
            });
            expect(delivered).toEqual([
                ["direct", 7],
                ["map", 7],
            ]);
            expect(initial.self?.extra.qty).toBe(0);
            expect(initial.links?.get("root")).toBe(initial);

            expect(() =>
                store.update((draft) => {
                    draft.self!.extra = { qty: 8 };
                    throw new Error("abort");
                }),
            ).toThrow("abort");
            expect(store.get("self", "extra", "qty")).toBe(7);
            expect(store.get("links", { key: "root" }, "extra", "qty")).toBe(7);
            expect(delivered).toHaveLength(2);
            expect(inheritedWrites).toBe(0);
        } finally {
            if (previous)
                Object.defineProperty(
                    Object.prototype,
                    "revisitsRoot",
                    previous,
                );
            else Reflect.deleteProperty(Object.prototype, "revisitsRoot");
        }
    });

    test("refreshes all aliases when a nested cyclic path reads a later key", () => {
        type Nested = { extra: { qty: number }; self?: Nested };
        const nested: Nested = { extra: { qty: 1 } };
        nested.self = nested;
        const store = createState({
            nested,
            alias: nested,
            links: new Map([["shared", nested]]),
            control: 0,
        });
        const direct = store.at("alias", "extra", "qty");
        const cyclic = store.at("nested", "self", "extra", "qty");
        const collection = store.at("links", { key: "shared" }, "extra", "qty");
        const delivered: [string, number | undefined][] = [];
        cyclic.subscribe((qty) => delivered.push(["cycle", qty]));
        direct.subscribe((qty) => delivered.push(["alias", qty]));
        collection.subscribe((qty) => delivered.push(["map", qty]));
        expect(store.at("control").set(1)).toBe(true);
        const initial = store.get();

        expect(() =>
            store.update((draft) => {
                draft.nested.extra = { qty: 4 };
                throw new Error("abort");
            }),
        ).toThrow("abort");
        expect(store.get()).toBe(initial);
        expect(delivered).toEqual([]);

        store.update((draft) => {
            draft.nested.extra = { qty: 7 };
        });
        expect(delivered).toEqual([
            ["cycle", 7],
            ["alias", 7],
            ["map", 7],
        ]);
        expect(direct.set(9)).toBe(true);
        expect(delivered.slice(3)).toEqual([
            ["cycle", 9],
            ["alias", 9],
            ["map", 9],
        ]);
        expect(store.live().nested).toBe(store.live().links.get("shared"));
        expect(initial.nested.extra.qty).toBe(1);
    });

    test("refreshes a cyclic typed-array path with an implicit buffer dependency", () => {
        type Nested = {
            item: { view: Uint8Array };
            self?: Nested;
        };
        const nested: Nested = { item: { view: new Uint8Array([2]) } };
        nested.self = nested;
        const store = createState({ nested, control: 0 });
        const address = store.at("nested", "self", "item", "view", 0);
        const delivered: (number | undefined)[] = [];
        address.subscribe((value) => delivered.push(value));
        expect(store.at("control").set(1)).toBe(true);
        const initial = store.get();
        expect(store.get("nested", "self", "item", "view", 0)).toBe(2);

        store.update((draft) => {
            draft.nested.item.view = new Uint8Array([3]);
        });
        expect(delivered).toEqual([3]);
        expect(store.get("nested", "self", "item", "view", 0)).toBe(3);
        expect(initial.nested.item.view[0]).toBe(2);
    });

    test("rebinds a newly present undefined field for a later point write", () => {
        const store = createState<{ control: number; extra?: number }>({
            control: 0,
        });
        const address = store.at("extra");
        const delivered: (number | undefined)[] = [];
        address.subscribe((value) => delivered.push(value));
        expect(store.at("control").set(1)).toBe(true);

        expect(
            store.update((draft) => {
                draft.extra = undefined;
            }),
        ).toBe(true);
        expect(delivered).toEqual([]);
        expect(address.set(42)).toBe(true);
        expect(delivered).toEqual([42]);

        store.update((draft) => {
            delete draft.extra;
        });
        expect(delivered).toEqual([42, undefined]);
        expect(store.set({ control: 1, extra: 12 })).toBe(true);
        expect(address.set(10)).toBe(true);
        expect(delivered).toEqual([42, undefined, 12, 10]);
    });

    test("rebinds a symbol field through a replaced Map entry before the next point write", () => {
        const key = Symbol("value");
        const store = createState({
            groups: new Map([["active", { [key]: 2 }]]),
            control: 0,
        });
        const address = store.at("groups", { key: "active" }, key);
        const delivered: (number | undefined)[] = [];
        address.subscribe((value) => delivered.push(value));
        expect(store.at("control").set(1)).toBe(true);
        const initial = store.get();

        expect(() =>
            store.update((draft) => {
                draft.groups.set("active", { [key]: 10 });
                throw new Error("abort");
            }),
        ).toThrow("abort");
        expect(store.get()).toBe(initial);
        expect(delivered).toEqual([]);

        store.update((draft) => {
            draft.groups.set("active", { [key]: 4 });
        });
        expect(address.set(5)).toBe(true);
        store.update((draft) => {
            draft.groups.delete("active");
        });
        expect(() => address.set(100)).toThrow(/existing own scalar field/);
        store.update((draft) => {
            draft.groups.set("active", { [key]: 6 });
        });
        expect(address.set(7)).toBe(true);
        expect(delivered).toEqual([4, 5, undefined, 6, 7]);
        expect(initial.groups.get("active")?.[key]).toBe(2);
    });

    test("batches an indexed subscription after its field moves to another node", async () => {
        const store = createState(
            { rows: [{ qty: 1 }, { qty: 2 }], control: 0 },
            { batch: true },
        );
        const address = store.at("rows", 0, "qty");
        const delivered: (number | undefined)[] = [];
        const stop = address.subscribe((value) => delivered.push(value));
        expect(store.at("control").set(1)).toBe(true);
        const held = store.live().rows[1];

        store.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
        });
        expect(address.set(8)).toBe(true);
        expect(held.qty).toBe(8);
        expect(delivered).toEqual([]);
        await new Promise<void>((done) => queueMicrotask(done));
        expect(delivered).toEqual([8]);

        stop();
        expect(address.set(10)).toBe(true);
        await new Promise<void>((done) => queueMicrotask(done));
        expect(delivered).toEqual([8]);
    });

    test("removes a failed listener and keeps delivering committed addresses", () => {
        const store = createState({ qty: 0 });
        const qty = store.at("qty");
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        try {
            qty.subscribe(() => {
                throw new Error("listener failed");
            });
            const called = vi.fn();
            qty.subscribe(called);
            store.update((draft) => {
                draft.qty = 4;
            });
            store.update((draft) => {
                draft.qty = 5;
            });
            expect(warn).toHaveBeenCalledTimes(1);
            expect(called.mock.calls).toEqual([[4], [5]]);
            expect(store.getActiveSubscribersCount()).toBe(1);
        } finally {
            warn.mockRestore();
        }
    });

    test("notifies addresses in order after committing record, array and Map edits together", () => {
        const store = createState({
            left: { rows: [{ qty: 1 }, { qty: 2 }], extra: { qty: 0 } },
            links: new Map([["current", { qty: 3 }]]),
            control: 0,
        });
        const row = store.at("left", "rows", 0, "qty");
        const extra = store.at("left", "extra", "qty");
        const link = store.at("links", { key: "current" }, "qty");
        const seen: unknown[] = [];
        row.subscribe((value) =>
            seen.push([
                "row",
                value,
                store.get("left", "extra", "qty"),
                store.get("links", { key: "current" }, "qty"),
            ]),
        );
        extra.subscribe((value) => seen.push(["extra", value]));
        link.subscribe((value) => seen.push(["link", value]));
        expect(store.at("control").set(1)).toBe(true);
        const old = store.get();
        const liveRow = store.live().left.rows[0];
        expect(() =>
            store.update((draft) => {
                draft.left.extra = { qty: 7 };
                draft.left.rows.push(draft.left.rows.shift()!);
                draft.links.set("current", { qty: 8 });
                throw new Error("abort");
            }),
        ).toThrow("abort");
        expect(store.get()).toBe(old);
        expect(seen).toEqual([]);

        expect(
            store.update((draft) => {
                draft.left.extra = { qty: 7 };
                draft.left.rows.push(draft.left.rows.shift()!);
                draft.links.set("current", { qty: 8 });
            }),
        ).toBe(true);
        expect(seen).toEqual([
            ["row", 2, 7, 8],
            ["extra", 7],
            ["link", 8],
        ]);
        expect(store.live().left.rows[1]).toBe(liveRow);
        expect(old.left.rows[0].qty).toBe(1);
        expect(old.left.extra.qty).toBe(0);
        expect(old.links.get("current")?.qty).toBe(3);
        expect(() => Reflect.set(liveRow, "qty", 99)).toThrow(/read-only/);

        expect(row.set(9)).toBe(true);
        expect(seen.slice(3)).toEqual([["row", 9, 7, 8]]);
    });

    test("deduplicates batched notifications across changed owners and rebinds the addresses", async () => {
        const shared = { item: { qty: 1 } };
        const store = createState(
            { shared, alias: { link: shared }, control: 0 },
            { batch: true },
        );
        const item = store.at("alias", "link", "item", "qty");
        const direct = store.at("shared", "item", "qty");
        const seen: unknown[] = [];
        item.subscribe((value) =>
            seen.push(["alias", value, store.get("shared", "item", "qty")]),
        );
        direct.subscribe((value) => seen.push(["direct", value]));
        expect(store.at("control").set(1)).toBe(true);
        await Promise.resolve();
        const first = store.get();

        expect(
            store.update((draft) => {
                draft.shared.item = { qty: 2 };
                draft.alias.link = { item: { qty: 3 } };
            }),
        ).toBe(true);
        expect(
            store.update((draft) => {
                draft.shared.item = { qty: 4 };
                draft.alias.link = draft.shared;
            }),
        ).toBe(true);
        expect(seen).toEqual([]);
        await Promise.resolve();
        expect(seen).toEqual([
            ["alias", 4, 4],
            ["direct", 4],
        ]);
        expect(store.live().alias.link).toBe(store.live().shared);
        expect(first.alias.link).toBe(first.shared);
        expect(first.shared.item.qty).toBe(1);

        expect(item.set(5)).toBe(true);
        await Promise.resolve();
        expect(seen.slice(2)).toEqual([
            ["alias", 5, 5],
            ["direct", 5],
        ]);
    });
});

test("a deferred map entry delivers its latest protected version through replacement and deletion", async () => {
    const state = createState(
        new Map([["active", { bytes: new Uint8Array([0]) }]]),
        { batch: true },
    );
    const address = state.at({ key: "active" });
    const observe = vi.fn();
    address.subscribe(observe);
    state.update((d) => {
        d.set("active", { bytes: new Uint8Array([1]) });
    });
    state.update((d) => {
        d.get("active")!.bytes[0] = 2;
    });
    await Promise.resolve();
    const snapshot = observe.mock.calls[0][0];
    expect(snapshot).toBe(state.get({ key: "active" }));
    expect(snapshot.bytes[0]).toBe(2);
    expect(() => {
        snapshot.bytes[0] = 9;
    }).toThrow();
    state.update((d) => {
        d.delete("active");
    });
    await Promise.resolve();
    expect(observe.mock.calls).toEqual([[snapshot], [undefined]]);
    expect(snapshot.bytes[0]).toBe(2);
});

test("binds a private path without changing caller segments or executing accessor selectors", () => {
    const store = createState({
        items: new Map([
            ["a", [{ v: 1 }]],
            ["b", [{ v: 2 }]],
        ]),
    });
    const selector = { key: "a" };
    const parts = Object.freeze(["items", selector, 0, "v"] as const);
    const field = store.at(...parts);
    const sum = store.sumBy("items", selector, "v");
    selector.key = "b";
    expect(store.get(...parts)).toBe(2);
    expect(sum.get()).toBe(1);
    expect(parts[2]).toBe(0);
    field.set(7);
    expect(store.get("items", { key: "a" }, "0", "v")).toBe(7);
    expect(sum.get()).toBe(7);
    let read = false;
    const invalid = {
        get key() {
            read = true;
            return "b";
        },
    };
    expect(() => store.get("missing", invalid)).toThrow(
        /Invalid state address/,
    );
    expect(() => store.at("items", invalid)).toThrow(/Invalid state address/);
    expect(read).toBe(false);
});

test("re-registering an emptied row group keeps other nodes and pending deliveries independent", async () => {
    const state = createState({ a: { v: 0 }, b: { v: 0 } }, { batch: true });
    const a = state.at("a", "v"),
        b = state.at("b", "v");
    const calls: string[] = [];
    const old = a.subscribe((v) => calls.push("old" + v));
    b.subscribe((v) => calls.push("b" + v));
    a.set(1);
    old();
    const next = a.subscribe((v) => calls.push("a" + v));
    b.set(1);
    a.set(2);
    await Promise.resolve();
    expect(calls).toEqual(["b1", "a2"]);
    next();
    b.set(2);
    await Promise.resolve();
    expect(calls).toEqual(["b1", "a2", "b2"]);
    expect(state.getActiveSubscribersCount()).toBe(1);
});
