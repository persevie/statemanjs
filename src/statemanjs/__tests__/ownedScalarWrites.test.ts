/** @jest-environment node */
import { createState } from "../index";
import type { AddressWrite } from "../index";

describe("atomic scalar address writes", () => {
    test("copies enumerable own symbols without invoking inherited setters", () => {
        const tag = Symbol("tag");
        const state = createState({ qty: 1, [tag]: 7 });
        const old = state.get();
        const setter = vi.fn();
        Object.defineProperty(Object.prototype, tag, {
            configurable: true,
            set: setter,
        });
        try {
            expect(state.at("qty").set(2)).toBe(true);
            expect(state.get()[tag]).toBe(7);
            expect(state.get().qty).toBe(2);
            expect(old.qty).toBe(1);
            expect(setter).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(Object.prototype, tag);
        }
    });

    test("commits once, notifies aliases and preserves historical rows", () => {
        const row = { qty: 1, label: "a" };
        const state = createState({
            rows: [row, { qty: 20, label: "b" }],
            alias: row,
        });
        const qty = state.at("rows", 0, "qty");
        const alias = state.at("alias", "qty");
        const old = state.get();
        const first = vi.fn();
        const sibling = vi.fn();
        const legacy = vi.fn();
        const events: string[] = [];
        qty.subscribe((value) => {
            first(value);
            expect(state.get("rows", 0, "qty")).toBe(value);
            expect(state.get().rows[0].qty).toBe(value);
            events.push("row");
        });
        alias.subscribe(() => events.push("alias"));
        state.at("rows", 0, "label").subscribe(sibling);
        state.subscribe(legacy, { properties: ["alias.qty"] });
        const computed = state.createSelector((value) => value.rows[0].qty * 2);
        const changed = vi.fn();
        computed.subscribe(changed);

        expect(qty.set(2)).toBe(true);
        expect(state.get("alias", "qty")).toBe(2);
        expect(qty.set(2)).toBe(false);
        expect(first.mock.calls).toEqual([[2]]);
        expect(events).toEqual(["row", "alias"]);
        expect(legacy).toHaveBeenCalledTimes(1);
        expect(changed).toHaveBeenCalledWith(4);
        expect(sibling).not.toHaveBeenCalled();
        expect(state.getRevision?.()).toBe(1);
        expect(old.rows[0].qty).toBe(1);
        expect(old.alias).toBe(old.rows[0]);
        expect(state.get().rows[1]).toBe(old.rows[1]);
    });

    test("commits through frozen backing without legacy filters and follows a moved slot", () => {
        const state = createState({ rows: [{ qty: 1 }, { qty: 10 }] });
        const qty = state.at("rows", 0, "qty");
        const before = state.get();
        const observe = vi.fn();
        qty.subscribe(observe);
        qty.set(3);
        expect(before.rows[0].qty).toBe(1);
        state.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
        });
        qty.set(11);
        expect(state.get().rows.map((row) => row.qty)).toEqual([11, 3]);
        state.set({ rows: [{ qty: 15 }, { qty: 20 }] });
        qty.set(16);
        expect(observe.mock.calls).toEqual([[3], [10], [11], [15], [16]]);
        expect(state.get().rows.map((row) => row.qty)).toEqual([16, 20]);
    });

    test("invalidates a moved address before root and address delivery", () => {
        const store = createState({
            rows: [{ qty: 1 }, { qty: 2 }],
            other: [0],
        });
        const qty = store.at("rows", 0, "qty");
        const regular = vi.fn();
        const root = vi.fn();
        const remove = qty.subscribe(vi.fn());
        qty.subscribe(regular);
        expect(qty.set(4)).toBe(true);
        remove();
        store.subscribe(() => root(store.get("rows", 0, "qty")));

        store.update((draft) => draft.other.push(1));
        store.update((draft) => draft.rows.unshift(draft.rows.pop()!));
        store.set({ rows: [{ qty: 8 }], other: [] });
        expect(qty.set(9)).toBe(true);
        expect(root.mock.calls).toEqual([[4], [2], [8], [9]]);
        expect(regular.mock.calls).toEqual([[4], [2], [8], [9]]);
    });

    test("uses a replacement address listener only on later commits", () => {
        const state = createState({ qty: 1 });
        const qty = state.at("qty");
        const first = vi.fn();
        const replacement = vi.fn();
        const unsubscribe = qty.subscribe((value) => {
            first(value);
            expect(state.get("qty")).toBe(value);
            unsubscribe();
            qty.subscribe(replacement);
        });

        expect(qty.set(2)).toBe(true);
        expect(first).toHaveBeenCalledWith(2);
        expect(replacement).not.toHaveBeenCalled();
        expect(qty.set(2)).toBe(false);
        expect(qty.set(3)).toBe(true);
        expect(first).toHaveBeenCalledTimes(1);
        expect(replacement).toHaveBeenCalledTimes(1);
        expect(replacement).toHaveBeenCalledWith(3);
    });

    test("advances unobserved selectors when an address commits", () => {
        const state = createState({ qty: 1 });
        const selected = state.createSelector((value) => value.qty * 2);
        expect(selected.get()).toBe(2);
        expect(state.at("qty").set(3)).toBe(true);
        expect(state.getRevision?.()).toBe(1);
        expect(selected.get()).toBe(6);
    });

    test("publishes a draft edit to an address and snapshot reader attached during the edit", () => {
        const row = { qty: 1 };
        const state = createState({ row, alias: row });
        const address = state.at("alias", "qty");
        const live = state.live().row;
        const delivered = vi.fn();
        const snapshots: ReturnType<typeof state.get>[] = [];

        expect(
            state.update((draft) => {
                draft.row.qty = 7;
                address.subscribe((value) => delivered(value, live.qty));
                snapshots.push(state.get());
                expect(snapshots[0].alias.qty).toBe(1);
                expect(delivered).not.toHaveBeenCalled();
            }),
        ).toBe(true);

        expect(delivered.mock.calls).toEqual([[7, 7]]);
        expect(state.get().alias.qty).toBe(7);
        expect(snapshots[0].alias.qty).toBe(1);
        expect(state.live().alias).toBe(live);
    });

    test("stages multi-field edits, revokes the writer and discards a failed batch", () => {
        const state = createState({ row: { qty: 1, name: "one" } });
        const qty = state.at("row", "qty");
        const name = state.at("row", "name");
        const original = state.get();
        let saved: AddressWrite | undefined;
        const observed = vi.fn();
        qty.subscribe((value) => {
            expect(state.get("row", "name")).toBe("two");
            expect(() => saved!(qty, 100)).toThrow(/expired/);
            observed(value);
        });
        expect(() =>
            state.updateFields((write) => {
                saved = write;
                write(qty, 10);
                expect(state.get("row", "qty")).toBe(1);
                expect(state.get()).toBe(original);
                throw new Error("abort");
            }),
        ).toThrow("abort");
        expect(() => saved!(qty, 100)).toThrow(/expired/);
        expect(state.get()).toBe(original);
        expect(observed).not.toHaveBeenCalled();

        expect(
            state.updateFields((write) => {
                saved = write;
                write(qty, 9);
                write(name, "two");
                write(qty, 2);
                expect(() => qty.set(99)).toThrow(/during an update/);
            }),
        ).toBe(true);
        expect(observed.mock.calls).toEqual([[2]]);
        expect(state.getRevision?.()).toBe(1);
        expect(original.row.name).toBe("one");
        expect(
            state.updateFields((write) => {
                write(qty, 3);
                write(qty, 2);
            }),
        ).toBe(false);
        expect(observed).toHaveBeenCalledTimes(1);
    });

    test("rejects foreign paths, invalid values, native metadata and async edits", async () => {
        const state = createState<{
            qty: number;
            absent?: number;
            rows: number[];
            bytes: Uint8Array;
            record: { x: number };
        }>({
            qty: 1,
            rows: [3],
            bytes: new Uint8Array(1),
            record: { x: 2 },
        });
        const other = createState({ qty: 5 }).at("qty");
        const qty = state.at("qty");
        const before = state.get();
        expect(() =>
            state.updateFields((write) => {
                write(qty, 3);
                write(other, 7);
            }),
        ).toThrow(/address of this owned state/);
        expect(() =>
            state.updateFields((write) => {
                write({ ...qty }, 2);
            }),
        ).toThrow(/address of this owned state/);
        expect(() => state.at("absent").set(4)).toThrow(
            /existing own scalar field/,
        );
        expect(() =>
            Reflect.apply(state.at("rows", "length").set, undefined, [0]),
        ).toThrow(/existing own scalar field/);
        expect(() =>
            Reflect.apply(state.at("bytes", 0).set, undefined, [1]),
        ).toThrow(/existing own scalar field/);
        expect(() => Reflect.apply(qty.set, undefined, [{}])).toThrow(
            /scalar value/,
        );
        expect(() =>
            Reflect.apply(state.at("record").set, undefined, [null]),
        ).toThrow(/own scalar field/);
        let late: unknown;
        expect(() =>
            // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
            state.updateFields(async (write) => {
                write(qty, 9);
                await Promise.resolve();
                try {
                    write(qty, 4);
                } catch (error) {
                    late = error;
                }
            }),
        ).toThrow(/synchronously/);
        await Promise.resolve();
        expect(late).toBeInstanceOf(TypeError);
        let returnedGetter: unknown;
        expect(
            state.updateFields((write) => ({
                get then() {
                    try {
                        write(qty, 2);
                    } catch (error) {
                        returnedGetter = error;
                    }
                    return undefined;
                },
            })),
        ).toBe(false);
        expect(returnedGetter).toBeInstanceOf(TypeError);
        expect(state.get()).toBe(before);
        expect(createState({ qty: 5 }).get("qty")).toBe(5);
    });

    test("coalesces batched fields and handles traversing Map entries", async () => {
        const state = createState(
            { entries: new Map([["sku", { qty: 1 }]]) },
            { batch: true },
        );
        const qty = state.at("entries", { key: "sku" }, "qty");
        const listener = vi.fn();
        qty.subscribe(listener);
        qty.set(2);
        qty.set(1);
        await Promise.resolve();
        expect(listener).not.toHaveBeenCalled();
        qty.set(7);
        qty.set(8);
        await Promise.resolve();
        expect(listener.mock.calls).toEqual([[8]]);
        state.update((draft) => {
            draft.entries.set("sku", { qty: 9 });
        });
        qty.set(10);
        await Promise.resolve();
        expect(listener.mock.calls).toEqual([[8], [10]]);
        expect(state.get("entries", { key: "sku" }, "qty")).toBe(10);
    });

    test("keeps subscriber cancellation and registration order across both paths", () => {
        const state = createState({ row: { qty: 1 } });
        const qty = state.at("row", "qty");
        const removed = vi.fn();
        const later = vi.fn();
        const stop = qty.subscribe(removed);
        const stopWhole = state.subscribe(() => {
            stop();
            qty.subscribe(later);
        });
        state.update((draft) => {
            draft.row.qty = 2;
        });
        expect(removed).not.toHaveBeenCalled();
        expect(later).not.toHaveBeenCalled();
        stopWhole();
        qty.set(3);
        state.update((draft) => {
            draft.row.qty = 20;
            draft.row = { qty: 4 };
        });
        qty.set(5);
        expect(later.mock.calls).toEqual([[3], [4], [5]]);
    });
});

test("same-record address batches preserve historical children, root cycles and notification order", () => {
    type Root = {
        sent: number;
        rate: number;
        shared: { n: number };
        parent?: Root;
    };
    const store = createState<Root>({ sent: 0, rate: 1, shared: { n: 9 } });
    const first = store.get();
    const sent = store.at("sent"),
        rate = store.at("rate");
    const calls: string[] = [];
    store.subscribe((s) => calls.push(s.sent + "/" + s.rate));
    rate.subscribe((n) => calls.push("rate" + n));
    sent.subscribe((n) => calls.push("sent" + n));
    store.updateFields((write) => {
        write(sent, 3);
        write(rate, 4);
    });
    const second = store.get();
    expect(second.shared).toBe(first.shared);
    expect(calls).toEqual(["3/4", "rate4", "sent3"]);
    store.update((d) => {
        d.parent = d;
    });
    const cyclic = store.get();
    store.updateFields((write) => {
        write(sent, 6);
        write(rate, 7);
    });
    expect(store.get().parent).toBe(store.get());
    expect(store.get().parent!.rate).toBe(7);
    expect(cyclic.parent!.rate).toBe(4);
    expect(first.sent).toBe(0);
});

test("same-record address batches inside a mixed array refresh every changed scalar", () => {
    const row = { n: 1, m: 2, child: { k: 3 } };
    const store = createState({ slots: [0, 0, row, 0, 0], row });
    const initial = store.get();
    const n = store.at("row", "n"),
        m = store.at("row", "m");
    store.updateFields((write) => {
        write(n, 9);
        write(m, 10);
    });
    const latest = store.get();
    expect(latest.slots[2]).toBe(latest.row);
    expect(latest.row).toEqual({ n: 9, m: 10, child: { k: 3 } });
    expect(initial.row.n).toBe(1);
    expect(initial.row.m).toBe(2);
});
