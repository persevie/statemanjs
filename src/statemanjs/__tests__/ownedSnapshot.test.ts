/** @jest-environment node */
import { createComputedState, createState } from "../index";

import { OwnedSnapshot } from "../service/ownedSnapshot";
import { DictionaryHistory } from "../service/dictionaryHistory";

describe("owned state snapshots", () => {
    test("seeds dictionary history once the root key set shrinks to one dictionary", () => {
        const entries = Object.fromEntries(
            Array.from({ length: 128 }, (_, i) => ["k" + i, i]),
        );
        const store = createState<{
            byId: Record<string, number>;
            other?: number;
        }>({
            byId: entries,
            other: 0,
        });
        const seed = vi.spyOn(DictionaryHistory, "seed");
        try {
            store.get();
            store.update((d) => {
                d.byId.k1 = -1;
            });
            // A row publication reads the snapshot with two root keys.
            expect(store.get().byId.k1).toBe(-1);
            // Two root keys: no seed is attempted.
            expect(seed).not.toHaveBeenCalled();
            store.update((d) => {
                delete d.other;
            });
            store.update((d) => {
                d.byId.k2 = -2;
            });
            expect(store.get().byId.k2).toBe(-2);
            expect(seed).toHaveBeenCalled();
            expect(seed.mock.results.at(-1)?.value).toBeInstanceOf(
                DictionaryHistory,
            );
        } finally {
            seed.mockRestore();
        }
    });

    test("a batched root subscription prepares its snapshot only at delivery", async () => {
        const store = createState({ rows: [] as number[] }, { batch: true });
        const read = vi.spyOn(OwnedSnapshot.prototype, "read");
        const notify = vi.fn();
        const stop = store.subscribe(notify);
        try {
            for (let i = 0; i < 32; i++)
                store.update((d) => {
                    d.rows.push(i);
                });
            expect(read).not.toHaveBeenCalled();
            await Promise.resolve();
            expect(read).toHaveBeenCalledTimes(1);
            expect(notify).toHaveBeenCalledTimes(1);
            expect(notify.mock.calls[0][0].rows).toHaveLength(32);
            const first = notify.mock.calls[0][0];
            store.update((d) => {
                d.rows.pop();
            });
            await Promise.resolve();
            expect(first.rows).toHaveLength(32);
            expect(notify.mock.calls[1][0].rows).toHaveLength(31);
        } finally {
            stop();
            read.mockRestore();
        }
    });

    test("keeps owned node initialization separate from inherited setters", () => {
        const previous = Object.getOwnPropertyDescriptor(
            Object.prototype,
            "bytes",
        );
        let calls = 0;
        let qty: number;
        Object.defineProperty(Object.prototype, "bytes", {
            configurable: true,
            set() {
                calls++;
            },
        });
        try {
            qty = createState({ row: { qty: 1 } }).get().row.qty;
        } finally {
            if (previous)
                Object.defineProperty(Object.prototype, "bytes", previous);
            else Reflect.deleteProperty(Object.prototype, "bytes");
        }
        expect(calls).toBe(0);
        expect(qty).toBe(1);
    });

    test("uses the original own-key reflector throughout nested acquisition", () => {
        const ownKeys = Reflect.ownKeys;
        const state = createState({
            first: { qty: 1 },
            second: { qty: 2 },
        });
        const before = state.get();
        let calls = 0;
        const child = new Proxy(
            { qty: 7 },
            {
                getPrototypeOf(target) {
                    Reflect.ownKeys = (value) => {
                        calls++;
                        return ownKeys(value);
                    };
                    return Reflect.getPrototypeOf(target);
                },
            },
        );
        try {
            state.set({ first: child, second: child });
        } finally {
            Reflect.ownKeys = ownKeys;
        }
        expect(calls).toBe(0);
        const published = state.get();
        expect(published.first).toBe(published.second);
        state.at("first", "qty").set(10);
        expect(state.live().second.qty).toBe(10);
        expect(published.second.qty).toBe(7);
        expect(before.second.qty).toBe(2);
    });

    test("uses the original descriptor and own-property checks during acquisition", () => {
        const getDescriptor = Object.getOwnPropertyDescriptor;
        const hasOwn = Object.hasOwn;
        const state = createState({ value: { checkedField: 1 } });
        const before = state.get();
        const trigger = createState(0);
        let descriptorCalls = 0;
        let ownershipCalls = 0;
        const entry = new Proxy(
            { checkedField: 321 },
            {
                getPrototypeOf(target) {
                    Object.getOwnPropertyDescriptor = (value, key) => {
                        if (key === "checkedField") descriptorCalls++;
                        return getDescriptor(value, key);
                    };
                    Object.hasOwn = (value, key) => {
                        if (
                            key === "value" &&
                            (value as PropertyDescriptor).value === 321
                        )
                            ownershipCalls++;
                        return hasOwn(value, key);
                    };
                    return Reflect.getPrototypeOf(target);
                },
            },
        );
        let replaced: boolean;
        let derived: number;
        try {
            replaced = state.set({ value: entry });
            derived = createComputedState(() => entry, [trigger]).get()
                .checkedField;
        } finally {
            Object.getOwnPropertyDescriptor = getDescriptor;
            Object.hasOwn = hasOwn;
        }

        expect(descriptorCalls).toBe(0);
        expect(ownershipCalls).toBe(0);
        expect(replaced).toBe(true);
        expect(derived).toBe(321);
        expect(state.live().value.checkedField).toBe(321);
        expect(before.value.checkedField).toBe(1);
    });

    test("keeps an extracted scalar snapshot through transitions to and from an object", () => {
        type Root = number | null | { row: { qty: number } };
        const store = createState<Root>(-0);
        const snapshot = store.get;
        const observed: Array<ReturnType<typeof snapshot>> = [];
        const stop = store.subscribe(() => observed.push(snapshot()));
        expect(Object.is(snapshot(), -0)).toBe(true);
        expect(store.set(NaN)).toBe(true);
        expect(store.set(NaN)).toBe(false);
        expect(store.set({ row: { qty: 1 } })).toBe(true);
        const old = snapshot();
        expect(Object.isFrozen(old)).toBe(true);
        expect(() =>
            store.update((draft) => {
                if (draft && typeof draft === "object") draft.row.qty = 9;
                throw new Error("rollback");
            }),
        ).toThrow("rollback");
        expect(snapshot()).toBe(old);
        expect(store.at("row", "qty").set(2)).toBe(true);
        expect(store.set(null)).toBe(true);
        expect(snapshot()).toBeNull();
        expect(snapshot).toBe(store.get);
        expect(observed).toEqual([
            NaN,
            { row: { qty: 1 } },
            { row: { qty: 2 } },
            null,
        ]);
        expect(old).toEqual({ row: { qty: 1 } });
        stop();
    });

    test.each([false, true])(
        "keeps repeated dense versions after moving a live row (null prototype %s)",
        (nullPrototype) => {
            const rows = [
                { id: 0, qty: 1 },
                { id: 1, qty: 2 },
                { id: 2, qty: 3 },
            ];
            if (nullPrototype) Object.setPrototypeOf(rows, null);
            const store = createState({ rows });
            const live = store.live().rows[0];
            const initial = store.get();
            const point = store.at("rows", 0, "qty");
            expect(point.set(5)).toBe(true);
            const previous = store.get();
            expect(point.set(6)).toBe(true);
            const edited = store.get();
            expect(edited.rows[1]).toBe(previous.rows[1]);
            expect(edited.rows[0].qty).toBe(6);
            store.update((draft) => {
                const head = Array.prototype.shift.call(draft.rows);
                Array.prototype.push.call(draft.rows, head);
            });
            const moved = store.get();
            expect(store.live().rows[2]).toBe(live);
            expect(moved.rows[2]).toBe(edited.rows[0]);
            expect(point.set(9)).toBe(true);
            const next = store.get();
            expect(next.rows[0]).toEqual({ id: 1, qty: 9 });
            expect(Reflect.getPrototypeOf(next.rows)).toBe(
                nullPrototype ? null : Array.prototype,
            );
            expect(Object.isFrozen(next.rows)).toBe(true);
            expect(moved.rows[0].qty).toBe(2);
            expect(previous.rows[0].qty).toBe(5);
            expect(initial.rows[0].qty).toBe(1);
        },
    );

    test("copies previous dense slots without consulting an inherited iterator", () => {
        const row = { qty: 1 };
        const rows = [row, { qty: 2 }, row];
        const store = createState({ rows, alias: rows });
        const previous = store.get();
        expect(store.at("rows", 0, "qty").set(7)).toBe(true);
        const original = Object.getOwnPropertyDescriptor(
            Array.prototype,
            Symbol.iterator,
        )!;
        let version: ReturnType<typeof store.get>;
        Object.defineProperty(Array.prototype, Symbol.iterator, {
            configurable: true,
            get() {
                if (this === previous.rows) throw Error("previous iterator");
                return original.value;
            },
        });
        try {
            version = store.get();
        } finally {
            Object.defineProperty(Array.prototype, Symbol.iterator, original);
        }
        expect(version.rows).toBe(version.alias);
        expect(version.rows[0]).toBe(version.rows[2]);
        expect(version.rows[0].qty).toBe(7);
        expect(version.rows[1]).toBe(previous.rows[1]);
        expect(previous.rows[0].qty).toBe(1);
        expect(Object.isFrozen(version.rows)).toBe(true);
    });

    test("copies dense history when the Array Iterator next operation changes", () => {
        const store = createState({ rows: [{ qty: 1 }, { qty: 2 }] });
        const previous = store.get();
        expect(store.at("rows", 0, "qty").set(7)).toBe(true);
        const prototype = Object.getPrototypeOf([].values());
        const original = Object.getOwnPropertyDescriptor(prototype, "next")!;
        let version: ReturnType<typeof store.get>;
        Object.defineProperty(prototype, "next", {
            ...original,
            value() {
                const slot = original.value.call(this);
                if (slot.value === previous.rows[0]) throw Error("old slot");
                return slot;
            },
        });
        try {
            version = store.get();
        } finally {
            Object.defineProperty(prototype, "next", original);
        }
        expect(version.rows[0].qty).toBe(7);
        expect(version.rows[1]).toBe(previous.rows[1]);
        expect(previous.rows[0].qty).toBe(1);
    });

    test("copies dense history using the original Array.from operation", () => {
        const store = createState({ rows: [{ qty: 1 }] });
        const previous = store.get();
        expect(store.at("rows", 0, "qty").set(7)).toBe(true);
        const original = Array.from;
        let version: ReturnType<typeof store.get>;
        try {
            Array.from = ((...args: unknown[]) => {
                if (args[0] === previous.rows)
                    throw Error("changed Array.from");
                return Reflect.apply(original, Array, args);
            }) as typeof Array.from;
            version = store.get();
        } finally {
            Array.from = original;
        }
        expect(version.rows[0].qty).toBe(7);
        expect(previous.rows[0].qty).toBe(1);
    });

    test.each(["isFrozen", "isSealed"] as const)(
        "projects shared state when the global %s predicate changes",
        (predicate) => {
            const row = { qty: 1 };
            const store = createState({ rows: [row], other: row });
            const original = Object[predicate];
            let version: ReturnType<typeof store.get>;
            try {
                Object[predicate] = () => true;
                version = store.get();
            } finally {
                Object[predicate] = original;
            }
            expect(version.rows[0].qty).toBe(1);
            expect(version.rows[0]).toBe(version.other);
            expect(Reflect.set(version.other, "qty", 7)).toBe(false);
            expect(Object.isFrozen(version)).toBe(true);
        },
    );

    test("freezes projected arrays and records when the global operation changes", () => {
        const store = createState({ rows: [{ qty: 1 }] });
        const freeze = Object.freeze;
        let version: ReturnType<typeof store.get>;
        try {
            Object.freeze = ((value: unknown) => value) as typeof Object.freeze;
            version = store.get();
        } finally {
            Object.freeze = freeze;
        }
        expect(Object.isFrozen(version)).toBe(true);
        expect(Object.isFrozen(version.rows)).toBe(true);
        expect(Reflect.set(version.rows[0], "qty", 9)).toBe(false);
        expect(store.live().rows[0].qty).toBe(1);
    });

    test("keeps private record sealing independent of the global operation", () => {
        const seal = Object.seal;
        let snapshot;
        const substitute = vi.fn(() => ({})) as typeof Object.seal;
        try {
            Object.seal = substitute;
            const store = createState({ qty: 1 });
            store.update((draft) => {
                draft.qty = 2;
            });
            snapshot = store.get();
        } finally {
            Object.seal = seal;
        }
        expect(substitute).not.toHaveBeenCalled();
        expect(snapshot.qty).toBe(2);
        expect(Object.isFrozen(snapshot)).toBe(true);
    });

    test("addressed writes copy a frozen record when the global predicate changes", () => {
        const store = createState({ row: { qty: 1 } });
        const address = store.at("row", "qty");
        const previous = store.get();
        const received: (number | undefined)[] = [];
        address.subscribe((value) => received.push(value));
        const isFrozen = Object.isFrozen;
        let changed;
        try {
            Object.isFrozen = () => false;
            changed = address.set(2);
        } finally {
            Object.isFrozen = isFrozen;
        }
        expect(changed).toBe(true);
        expect(received).toEqual([2]);
        expect(previous.row.qty).toBe(1);
        expect(store.get().row.qty).toBe(2);
    });

    test("reuses unchanged frozen rows and releases new versions only after a commit", () => {
        const store = createState({ rows: [{ qty: 1 }, { qty: 5 }] });
        const live = store.live().rows[0];
        const address = store.at("rows", 0, "qty");
        const first = store.get();
        const notifications: number[] = [];
        address.subscribe((value) => {
            notifications.push(value!);
        });
        expect(Object.isFrozen(first.rows[0])).toBe(true);
        expect(Object.isFrozen(first.rows)).toBe(true);
        expect(Object.keys(live)).toEqual(["qty"]);
        expect(Object.getOwnPropertyDescriptor(live, "qty")?.value).toBe(1);
        expect(Reflect.set(first.rows[0], "qty", 15)).toBe(false);
        expect(() =>
            store.update((draft) => {
                draft.rows[0].qty = 2;
                expect(store.get()).toBe(first);
                throw new Error("abort");
            }),
        ).toThrow("abort");
        expect(store.get()).toBe(first);
        expect(notifications).toEqual([]);

        store.update((draft) => {
            draft.rows[0].qty = 3;
        });
        expect(store.get("rows", 0, "qty")).toBe(3);
        expect(notifications).toEqual([3]);
        expect(live.qty).toBe(3);
        const second = store.get();
        expect(second).not.toBe(first);
        expect(second.rows[1]).toBe(first.rows[1]);
        expect(first.rows[0].qty).toBe(1);
        expect(second.rows[0].qty).toBe(3);
        expect(store.get()).toBe(second);
        store.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
        });
        expect(store.get().rows[1]).toBe(second.rows[0]);
        expect(store.live().rows[1]).toBe(live);
    });

    test("acquires historical data when reusing a piece of a snapshot", () => {
        const store = createState({ left: { qty: 1 }, right: { qty: 2 } });
        const older = store.get();
        store.update((draft) => {
            draft.left.qty = 8;
        });
        store.update((draft) => {
            draft.right = older.left;
        });
        expect(store.live().right.qty).toBe(1);
        expect(store.live().right).not.toBe(store.live().left);
        store.update((draft) => {
            draft.right.qty = 4;
        });
        expect(older.left.qty).toBe(1);
        store.set({ left: { qty: 10 }, right: { qty: 11 } });
        expect(store.get().right.qty).toBe(11);
    });

    test("shares certified initial history while keeping independent live edits", () => {
        const history = createState({ qty: 1 }).get();
        const external = Object.freeze({ nested: { qty: 2 } });
        const seed: {
            row: { qty: number };
            map: Map<{ qty: number }, number>;
            external: typeof external;
        } = { row: history, map: new Map([[history, 11]]), external };
        const store = createState(seed);
        const live = store.live().row;
        const first = store.get();
        expect(first.row).toBe(history);
        expect(first.map.get(first.row)).toBe(11);
        const sibling = createState(seed);
        expect(sibling.get().row).toBe(history);
        expect(live).not.toBe(sibling.live().row);
        expect(() =>
            store.update((draft) => {
                draft.row.qty = 7;
                throw Error("cancel edit");
            }),
        ).toThrow("cancel edit");
        expect(store.get()).toBe(first);
        expect(store.at("row", "qty").set(4)).toBe(true);
        external.nested.qty = 8;
        expect(live.qty).toBe(4);
        expect(store.live().external.nested.qty).toBe(2);
        expect(sibling.live().row.qty).toBe(1);
        expect(history.qty).toBe(1);
        const second = store.get();
        expect(second.map.get(second.row)).toBe(11);
    });

    test("keeps distinct snapshot Map keys after independent imports of one record", () => {
        const row = createState({ qty: 1 }).get();
        const store = createState({
            left: row,
            right: { qty: 2 },
            items: new Map<typeof row, number>(),
        });
        store.update((draft) => {
            draft.right = row;
            draft.items.set(draft.left, 10);
            draft.items.set(draft.right, 20);
        });
        const state = store.get();
        expect(store.live().left).not.toBe(store.live().right);
        expect(state.left).not.toBe(state.right);
        expect(state.items.size).toBe(2);
        expect(state.items.get(state.left)).toBe(10);
        expect(state.items.get(state.right)).toBe(20);
    });

    test("projects a cycle added to a scalar record before the first snapshot", () => {
        type Row = { qty: number; link?: Row };
        const row: Row = { qty: 1 };
        const store = createState({ row, other: row, empty: {} });
        const live = store.live().row;
        expect(store.at("row", "qty").set(2)).toBe(true);
        expect(live.qty).toBe(2);
        expect(Object.getOwnPropertyDescriptor(live, "qty")).toMatchObject({
            configurable: true,
            writable: true,
        });
        expect(() =>
            store.update((draft) => {
                draft.row.link = draft.row;
                throw Error("abort");
            }),
        ).toThrow("abort");
        expect(live.link).toBeUndefined();
        store.update((draft) => {
            draft.row.link = draft.row;
        });
        const version = store.get();
        expect(version.row.link).toBe(version.row);
        expect(version.other).toBe(version.row);
        expect(version.row.qty).toBe(2);
        expect(Object.isFrozen(version.row)).toBe(true);
        expect(Object.isFrozen(version.empty)).toBe(true);
        expect(row.link).toBeUndefined();
        expect(row.qty).toBe(1);
    });

    test("reimports direct and nested historical keys with one identity", () => {
        const tag = Symbol("tag");
        const row = Object.assign(Object.create(null), { qty: 1 }) as {
            qty: number;
            [tag]: symbol;
        };
        Object.defineProperty(row, tag, { value: tag });
        const source = createState({
            row,
            map: new Map([[row, row]]),
            set: new Set([row]),
        });
        const version = source.get();
        expect(version.map.get(version.row)).toBe(version.row);
        expect(version.set.has(version.row)).toBe(true);

        source.at("row", "qty").set(2);
        const input = { direct: version.row, nested: version };
        const imported = createState(input).live();
        expect(imported.direct.qty).toBe(1);
        expect(imported.nested.row).toBe(imported.direct);
        expect(imported.nested.map.get(imported.direct)).toBe(imported.direct);
        expect(imported.nested.set.has(imported.direct)).toBe(true);

        const copied = createState(input).copy();
        expect(copied.nested.row).toBe(copied.direct);
        expect(copied.nested.map.get(copied.direct)).toBe(copied.direct);
        expect(copied.nested.set.has(copied.direct)).toBe(true);
        expect(Object.getPrototypeOf(copied.direct)).toBeNull();
        expect(
            Object.getOwnPropertyDescriptor(copied.direct, tag),
        ).toMatchObject({
            value: tag,
            enumerable: false,
        });
        expect(Reflect.set(copied.direct, "qty", 9)).toBe(true);
        expect(version.row.qty).toBe(1);
    });

    test("reimports frozen composite record keys and cyclic hidden links", () => {
        const link = Symbol("link");
        type Row = { qty: number; [link]?: Row };
        const left: Row = { qty: 1 };
        const right: Row = { qty: 2 };
        Object.defineProperty(left, link, { value: right });
        Object.defineProperty(right, link, { value: left });
        const store = createState({
            left,
            right,
            map: new Map([[left, right]]),
            set: new Set([left]),
        });
        const older = store.get();
        expect(Object.isFrozen(older.left)).toBe(true);
        expect(older.left[link]).toBe(older.right);
        expect(older.right[link]).toBe(older.left);
        expect(older.map.get(older.left)).toBe(older.right);
        expect(older.set.has(older.left)).toBe(true);
        expect(Reflect.set(older.left, "qty", 9)).toBe(false);

        expect(store.at("left", "qty").set(5)).toBe(true);
        expect(store.get().map.get(store.get().left)?.qty).toBe(2);
        expect(older.left.qty).toBe(1);

        const input = { direct: older.left, whole: older };
        const imported = createState(input).live();
        const detached = createState(input).copy();
        for (const copy of [imported, detached]) {
            expect(copy.whole.left).toBe(copy.direct);
            expect(copy.whole.right[link]).toBe(copy.direct);
            expect(copy.whole.map.get(copy.direct)).toBe(copy.whole.right);
            expect(copy.whole.set.has(copy.direct)).toBe(true);
            expect(
                Object.getOwnPropertyDescriptor(copy.direct, link)?.enumerable,
            ).toBe(false);
        }
    });

    test("projects own composite fields without invoking prototype setters", () => {
        const key = Symbol("link");
        const child = { qty: 2 };
        const input = { child, [key]: child };
        Object.defineProperty(input, "__proto__", {
            value: child,
            enumerable: true,
        });
        const store = createState(input);
        const setter = vi.fn();
        Object.defineProperty(Object.prototype, key, {
            configurable: true,
            set: setter,
        });
        try {
            const snapshot = store.get();
            expect(setter).not.toHaveBeenCalled();
            expect(Object.getPrototypeOf(snapshot)).toBe(Object.prototype);
            expect(
                Object.getOwnPropertyDescriptor(snapshot, "__proto__"),
            ).toMatchObject({
                value: snapshot.child,
                enumerable: true,
                writable: false,
            });
            expect(snapshot[key]).toBe(snapshot.child);
        } finally {
            Reflect.deleteProperty(Object.prototype, key);
        }
    });

    test("a selected array follows deferred edits and gives the root its own snapshot", () => {
        const shared = { sent: 0 };
        const store = createState({
            files: [shared, shared],
            untouched: { label: "ok" },
        });
        const first = store.get("files")!;
        const live = store.live().files[0];
        const field = store.at("files", 0, "sent");
        field.set(1);
        expect(store.get("files")![0].sent).toBe(1);
        field.set(2);
        const next = store.get("files")!;
        expect(next[0]).toBe(next[1]);
        expect(next[1].sent).toBe(2);
        expect(first[0].sent).toBe(0);
        expect(Object.isFrozen(next)).toBe(true);
        const root = store.get();
        expect(root.untouched.label).toBe("ok");
        expect(root.files[0].sent).toBe(2);
        expect(store.get("files")).toBe(next);
        store.update((draft) => {
            draft.files = [{ sent: 9 }];
        });
        expect(store.get("files")).toEqual([{ sent: 9 }]);
        expect(live.sent).toBe(2);
        expect(root.files).toHaveLength(2);
    });

    test("an independent array reader never returns a removed or replaced branch", () => {
        const state = createState({
            lists: [
                [1, 2],
                [3, 4],
            ],
        });
        const left = state.get("lists", 0)!;
        const right = state.get("lists", 1)!;
        expect(state.get("lists", 0)).toBe(left);
        state.update((draft) => {
            draft.lists.reverse();
        });
        expect(state.get("lists", 0)).toEqual([3, 4]);
        state.at("lists", 0, 0).set(5);
        expect(state.get("lists", 0)).toEqual([5, 4]);
        expect(left).toEqual([1, 2]);
        expect(right).toEqual([3, 4]);
        state.set({ lists: [] });
        expect(state.get("lists", 0)).toBeUndefined();
        expect(state.get()).toEqual({ lists: [] });
    });

    test("an isolated branch capture retains cyclic children and old length after appends", () => {
        type Row = { sent: number; rows?: Row[] };
        const items: Row[] = [
            { sent: 1 },
            { sent: 2 },
            { sent: 3 },
            { sent: 4 },
        ];
        items[2].rows = items;
        const state = createState({ items });
        const version = state.get("items")!;
        state.update((draft) => {
            draft.items.push({ sent: 5 });
        });
        state.update((draft) => {
            draft.items[0].sent = 9;
        });
        const next = state.get("items")!;
        expect(version).toHaveLength(4);
        expect(version[0].sent).toBe(1);
        expect(version[2].rows).toBe(version);
        expect(next).toHaveLength(5);
        expect(next[2].rows).toBe(next);
        expect(next[0].sent).toBe(9);
        const imported = createState({ version, shared: version[2] }).get();
        expect(imported.version[2]).toBe(imported.shared);
        expect(imported.shared.rows).toBe(imported.version);
    });

    test("path reads reuse a published dense array across aliases and respect older captures", () => {
        const key = Symbol("files");
        const files = [{ sent: 0 }, { sent: 1 }];
        const store = createState({ files, nested: { [key]: files } });
        const held = store.get();
        expect(store.get("nested", key)).toBe(held.files);
        const live = store.live().files[0];
        store.update((draft) => {
            draft.files[0].sent = 2;
        });
        const addressed = store.get("files");
        const next = store.get();
        expect(store.get("nested", key)).toBe(addressed);
        expect(next.files[0].sent).toBe(2);
        expect(held.files[0].sent).toBe(0);
        const notifications: number[] = [];
        store.subscribe((version) => {
            const rows = store.get("nested", key);
            expect(rows).toBe(version.files);
            expect(rows![1]).toBe(held.files[1]);
            notifications.push(rows![0].sent);
        });
        store.update((draft) => {
            draft.files[0].sent = 3;
        });
        expect(notifications).toEqual([3]);
        expect(live.sent).toBe(3);
        expect(addressed![0].sent).toBe(2);
    });

    test("reuses unchanged array branches and preserves their aliases across versions", () => {
        const right = [{ qty: 10 }, { qty: 20 }];
        const store = createState({
            left: [{ qty: 1 }, { qty: 2 }],
            right,
            alias: right,
            map: new Map([[right, right]]),
        });
        const first = store.get();
        const qty = store.at("left", 0, "qty");
        qty.set(3);
        const second = store.get();
        expect(second.right).toBe(first.right);
        expect(second.alias).toBe(first.right);
        expect(second.map.get(second.right)).toBe(first.right);
        expect(second.left).not.toBe(first.left);
        expect(second.left[1]).toBe(first.left[1]);
        expect(first.left[0].qty).toBe(1);
        expect(second.left[0].qty).toBe(3);
    });

    test("publishes only the edited file at each aliased position in a multi-field commit", () => {
        const file = { sent: 0, rate: 1 };
        const store = createState({
            files: [file, { sent: 10, rate: 2 }, file],
            active: [file],
        });
        const before = store.get();
        const live = store.live().files[0];
        const notify = vi.fn();
        store.subscribe(notify);
        store.update((draft) => {
            draft.files[0].sent = 4;
            draft.active[0].rate = 3;
        });
        expect(notify).toHaveBeenCalledTimes(1);
        const after = store.get();
        expect(notify.mock.calls[0][0]).toBe(after);
        expect(after.files[0]).toBe(after.active[0]);
        expect(after.files[2]).toBe(after.files[0]);
        expect(after.files[1]).toBe(before.files[1]);
        expect(after.files[0]).toEqual({ sent: 4, rate: 3 });
        expect(Object.isFrozen(after.files[0])).toBe(true);
        expect(before.files[0]).toEqual({ sent: 0, rate: 1 });
        expect(live).toBe(store.live().active[0]);
        expect(live.rate).toBe(3);
        expect(() =>
            store.update((draft) => {
                draft.active[0].sent = 8;
                draft.active[0].rate = 5;
                throw new Error("cancel");
            }),
        ).toThrow("cancel");
        expect(store.get()).toBe(after);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    test("a hidden symbol becoming a graph edge keeps snapshot identity and protection", () => {
        const link = Symbol("link");
        type File = { sent: number; [link]?: number | File };
        const file: File = { sent: 0 };
        Object.defineProperty(file, link, { value: 0, enumerable: false });
        const store = createState<File[]>([file, { sent: 1 }]);
        const before = store.get();
        store.update((draft) => {
            draft[0].sent = 2;
            draft[0][link] = draft[1];
        });
        const after = store.get();
        expect(after[0][link]).toBe(after[1]);
        expect(after[1]).toBe(before[1]);
        expect(before[0][link]).toBe(0);
        expect(
            Object.getOwnPropertyDescriptor(after[0], link)?.enumerable,
        ).toBe(false);
        store.update((draft) => {
            draft[1].sent = 3;
        });
        const current = store.get();
        expect(current[0][link]).toBe(current[1]);
        expect(after[1].sent).toBe(1);
        expect(current[1].sent).toBe(3);
    });

    test("preserves array keys and a scalar prefix when a later revision adds a graph edge", () => {
        type Row = { qty: number; previous?: Row };
        const rows: Row[] = [{ qty: 1 }, { qty: 2 }];
        const source = createState({ rows, map: new Map([[rows, rows]]) });
        const older = source.get();
        source.update((draft) => {
            draft.rows[1].previous = draft.rows[0];
        });
        const current = source.get();
        expect(older.map.get(older.rows)).toBe(older.rows);
        expect(current.map.get(current.rows)).toBe(current.rows);
        expect(current.rows[1].previous).toBe(current.rows[0]);
        expect(older.rows[1].previous).toBeUndefined();
        const reimported = createState({
            rows: older.rows,
            whole: older,
        }).live();
        expect(reimported.whole.map.get(reimported.rows)).toBe(reimported.rows);
        expect(reimported.rows[0].qty).toBe(1);
    });

    test("detects in-place scalar slot writes on a previously published array", () => {
        const store = createState({ slots: [0, NaN, 2] });
        const first = store.get();
        const scalar = store.at("slots", 0);
        expect(scalar.set(-0)).toBe(true);
        const second = store.get();
        expect(Object.is(second.slots[0], -0)).toBe(true);
        expect(Object.is(first.slots[0], 0)).toBe(true);
        expect(second.slots[1]).toBeNaN();
        store.update((draft) => {
            delete draft.slots[2];
        });
        const sparse = store.get();
        expect(2 in sparse.slots).toBe(false);
        expect(second.slots[2]).toBe(2);
    });

    test("retains holes and additional keys when a certified array changes shape", () => {
        const tag = Symbol("tag");
        type Slots = number[] & { [tag]?: number };
        const store = createState({ slots: [1, 2, 3] as Slots });
        const dense = store.get();
        store.update((draft) => {
            delete draft.slots[1];
            draft.slots[tag] = 4;
        });
        const sparse = store.get();
        store.update((draft) => {
            draft.slots[0] = 5;
        });
        const latest = store.get();
        expect(dense.slots).toEqual([1, 2, 3]);
        expect(1 in sparse.slots).toBe(false);
        expect(1 in latest.slots).toBe(false);
        expect(latest.slots[tag]).toBe(4);
        expect(sparse.slots[0]).toBe(1);
        expect(latest.slots[0]).toBe(5);
    });

    test.each([false, true])(
        "reimports source arrays after a certified dense backing becomes sparse (null prototype %s)",
        (bare) => {
            const values = [{ qty: 1 }, { qty: 2 }, { qty: 3 }];
            if (bare) Object.setPrototypeOf(values, null);
            const source = createState({ rows: values });
            const live = source.live();
            const first = source.get();
            const imported = createState(live);
            const historical = createState({
                snapshot: first,
                row: first.rows[0],
            });
            expect(historical.get().snapshot.rows[0]).toBe(
                historical.get().row,
            );

            source.update((draft) => {
                delete draft.rows[1];
                draft.rows.length = 5;
            });
            const sparse = createState(live).get();
            expect(sparse.rows).toHaveLength(5);
            expect(Object.hasOwn(sparse.rows, "1")).toBe(false);
            expect(Object.hasOwn(sparse.rows, "4")).toBe(false);
            expect(Object.getPrototypeOf(sparse.rows)).toBe(
                bare ? null : Array.prototype,
            );

            source.update((draft) => {
                draft.rows[1] = { qty: 80 };
            });
            expect(createState(live).get().rows[1].qty).toBe(80);
            expect(Object.hasOwn(sparse.rows, "1")).toBe(false);
            expect(imported.live().rows[1].qty).toBe(2);
            expect(first.rows[1].qty).toBe(2);
        },
    );

    test.each(["length growth", "skipped index"])(
        "preserves holes introduced by %s",
        (edit) => {
            const store = createState({ slots: [1, 2] });
            const previous = store.get();
            store.update((draft) => {
                if (edit === "length growth") draft.slots.length = 4;
                else draft.slots[3] = 4;
            });
            const current = store.get();
            expect(current.slots).toHaveLength(4);
            expect(Object.keys(current.slots)).toEqual(
                edit === "length growth" ? ["0", "1"] : ["0", "1", "3"],
            );
            expect(Object.hasOwn(current.slots, "2")).toBe(false);
            expect(previous.slots).toEqual([1, 2]);
        },
    );

    test.each(["01", Symbol("tag")])(
        "retains an extra own key %s after a structural edit and another write",
        (key) => {
            const store = createState([1, 2] as number[] &
                Record<PropertyKey, number>);
            const previous = store.get();
            store.update((draft) => {
                draft[key] = 3;
                draft.push(draft.shift()!);
            });
            const rotated = store.get();
            expect(Reflect.ownKeys(rotated)).toEqual(["0", "1", "length", key]);
            expect(rotated[key]).toBe(3);
            expect(Object.hasOwn(previous, key)).toBe(false);

            store.update((draft) => {
                draft[0] = 4;
            });
            expect(store.get()[key]).toBe(3);
            expect(rotated[0]).toBe(2);
        },
    );

    test("preserves observed descriptor order during a noncanonical array import", () => {
        const slots = [1, 2, 3];
        Object.defineProperty(slots, "1", { enumerable: false });
        const read: PropertyKey[] = [];
        const input = new Proxy(slots, {
            ownKeys: () => ["2", "0", "1", "length"],
            getOwnPropertyDescriptor(target, key) {
                read.push(key);
                return Reflect.getOwnPropertyDescriptor(target, key);
            },
            get() {
                throw new Error("Acquisition must read own descriptors");
            },
        });
        const state = createState(input);
        const first = state.get();
        expect(read).toEqual(["length", "2", "0", "1"]);
        expect(Array.from(first)).toEqual([1, 2, 3]);
        expect(Object.keys(first)).toEqual(["0", "2"]);
        expect(Object.isFrozen(first)).toBe(true);
    });

    test("retires a dense null-prototype array when a draft makes it sparse", () => {
        const values = [{ qty: 1 }, { qty: 2 }, { qty: 3 }];
        Object.setPrototypeOf(values, null);
        const store = createState({
            values,
            alias: values,
            mirror: [values[0]],
        });
        const live = store.live().values;
        const first = store.get();
        store.update((draft) => {
            delete draft.values[1];
        });

        const second = store.get();
        expect(second.values).toBe(second.alias);
        expect(Object.getPrototypeOf(second.values)).toBeNull();
        expect(Object.isFrozen(second.values)).toBe(true);
        expect(second.values.length).toBe(3);
        expect(Object.hasOwn(second.values, "1")).toBe(false);
        expect(Object.hasOwn(live, "1")).toBe(false);
        expect(first.values[1].qty).toBe(2);

        store.at("mirror", 0, "qty").set(7);
        const third = store.get();
        expect(third.values[0]).toBe(third.mirror[0]);
        expect(third.values[0].qty).toBe(7);
        expect(second.values[0].qty).toBe(1);
    });

    test("preserves hidden array slots and the null prototype", () => {
        const slots = [1, 2];
        const dense = [4, 5];
        Object.setPrototypeOf(slots, null);
        Object.setPrototypeOf(dense, null);
        Object.defineProperty(slots, "1", { value: 2, enumerable: false });
        const store = createState({ slots, dense });
        const first = store.get();
        store.update((draft) => {
            draft.slots[0] = 3;
            draft.dense[0] = 6;
        });
        const second = store.get();
        expect(Object.getPrototypeOf(second.slots)).toBeNull();
        expect(Object.getPrototypeOf(second.dense)).toBeNull();
        expect(Object.keys(second.slots)).toEqual(["0"]);
        expect(Object.keys(second.dense)).toEqual(["0", "1"]);
        expect(second.slots[1]).toBe(2);
        expect(first.slots[0]).toBe(1);
        expect(second.slots[0]).toBe(3);
        expect(first.dense[0]).toBe(4);
        expect(second.dense[0]).toBe(6);
    });

    test("retains a sparse array's scalar prefix when a late slot gains a native alias", () => {
        const head = { qty: 3 };
        const rows = new Array<typeof head | DataView>(5);
        Object.defineProperty(rows, "0", { value: head });
        rows[3] = head;
        Object.setPrototypeOf(rows, null);
        const bytes = new Uint8Array([9, 4]);
        const store = createState({
            rows,
            bytes,
            view: new DataView(bytes.buffer),
        });
        const before = store.get();
        expect(before.rows[0]).toBe(before.rows[3]);
        const live = store.live().rows[0];

        store.update((draft) => {
            draft.rows[4] = draft.view;
        });

        const after = store.get();
        expect(after.rows[0]).toBe(before.rows[0]);
        expect(after.rows[3]).toBe(after.rows[0]);
        expect(after.rows[4]).toBe(after.view);
        expect(store.live().rows[0]).toBe(live);
        expect(Reflect.ownKeys(after.rows)).toEqual(["0", "3", "4", "length"]);
        expect(Object.getPrototypeOf(after.rows)).toBeNull();
        expect(Object.isFrozen(after.rows)).toBe(true);
        expect(Object.hasOwn(before.rows, "4")).toBe(false);
        expect(Object.getOwnPropertyDescriptor(after.rows, "0")).toMatchObject({
            enumerable: false,
            configurable: false,
            writable: false,
        });

        const restored = createState(after);
        const restoredVersion = restored.get();
        expect(restoredVersion.rows[4]).toBe(restoredVersion.view);
        restored.update((draft) => {
            expect(Reflect.set(draft.bytes, 0, 17)).toBe(true);
        });
        expect(restored.get().view.getUint8(0)).toBe(17);
        expect(after.view.getUint8(0)).toBe(9);
    });

    test("keeps internal array bookkeeping out of inherited index setters", () => {
        const size = 300;
        const index = "257";
        const rows = Array.from({ length: size }, (_, qty) => ({
            qty,
            child: { qty },
        }));
        const composed = createState({ rows });
        const permuted = createState(rows.map(({ qty }) => ({ qty })));
        const prior = permuted.get();
        permuted.update((draft) => {
            const first = draft[0];
            draft[0] = draft[1];
            draft[1] = first;
        });
        const occurrence = { qty: 7 };
        const repeated = createState(
            Array.from({ length: size }, () => occurrence),
        );

        const length = Array.prototype.length;
        const original = Object.getOwnPropertyDescriptor(
            Array.prototype,
            index,
        );
        let calls = 0;
        let values: number[] | undefined;
        Object.defineProperty(Array.prototype, index, {
            configurable: true,
            set() {
                calls++;
                throw new Error("inherited setter received a private value");
            },
        });
        try {
            values = [
                createState({ rows }).live().rows[size - 1].qty,
                composed.copy().rows[size - 1].qty,
                composed.get().rows[size - 1].child.qty,
                permuted.get()[0].qty,
                repeated.get()[size - 1].qty,
            ];
        } finally {
            if (original)
                Object.defineProperty(Array.prototype, index, original);
            else Reflect.deleteProperty(Array.prototype, index);
            Array.prototype.length = length;
        }
        expect(calls).toBe(0);
        expect(values).toEqual([size - 1, size - 1, size - 1, 1, 7]);
        expect(prior[0].qty).toBe(0);
    });

    test("projects a dense ordinary array without invoking inherited index setters", () => {
        const store = createState(Array.from({ length: 192 }, (_, i) => i));
        const index = "171";
        const previous = Object.getOwnPropertyDescriptor(
            Array.prototype,
            index,
        );
        let inheritedWrites = 0;
        let snapshot: ReturnType<typeof store.get>;
        Object.defineProperty(Array.prototype, index, {
            configurable: true,
            set() {
                inheritedWrites++;
            },
        });
        try {
            snapshot = store.get();
        } finally {
            if (previous)
                Object.defineProperty(Array.prototype, index, previous);
            else Reflect.deleteProperty(Array.prototype, index);
        }
        expect(inheritedWrites).toBe(0);
        expect(snapshot[171]).toBe(171);
        expect(Object.getPrototypeOf(snapshot)).toBe(Array.prototype);
        expect(Object.isFrozen(snapshot)).toBe(true);
    });

    test("projects sparse named properties without invoking inherited setters", () => {
        const key = "privateSparseSlot";
        const rows = new Array<{ bytes: Uint8Array }>(9);
        rows[7] = { bytes: new Uint8Array([4]) };
        Object.defineProperty(rows, key, {
            value: { qty: 1 },
            enumerable: true,
        });
        const store = createState({ rows });
        const previous = Object.getOwnPropertyDescriptor(Array.prototype, key);
        let calls = 0;
        let version: ReturnType<typeof store.get>;
        try {
            Object.defineProperty(Array.prototype, key, {
                configurable: true,
                set() {
                    calls++;
                },
            });
            version = store.get();
        } finally {
            if (previous) Object.defineProperty(Array.prototype, key, previous);
            else Reflect.deleteProperty(Array.prototype, key);
        }
        expect(calls).toBe(0);
        expect(Object.hasOwn(version.rows, "0")).toBe(false);
        expect(version.rows[7].bytes[0]).toBe(4);
        expect(Object.getOwnPropertyDescriptor(version.rows, key)).toEqual({
            value: { qty: 1 },
            enumerable: true,
            writable: false,
            configurable: false,
        });
    });

    test("keeps own mixed snapshot slots when an array prototype has an index setter", () => {
        type Row = { qty: number; link?: Row };
        const rows: Row[] = Array.from({ length: 192 }, (_, qty) => ({
            qty,
        }));
        rows[0].link = rows[1];
        const store = createState({ rows });
        const point = store.at("rows", 171, "qty");
        const key = "171";
        const previous = Object.getOwnPropertyDescriptor(Array.prototype, key);
        let inheritedWrites = 0;
        let first: ReturnType<typeof store.get>;
        let current: ReturnType<typeof store.get>;
        try {
            Object.defineProperty(Array.prototype, key, {
                configurable: true,
                set() {
                    inheritedWrites++;
                },
            });
            first = store.get();
            point.set(500);
            current = store.get();
        } finally {
            if (previous) Object.defineProperty(Array.prototype, key, previous);
            else Reflect.deleteProperty(Array.prototype, key);
        }
        expect(inheritedWrites).toBe(0);
        expect(first.rows[171].qty).toBe(171);
        expect(current.rows[171].qty).toBe(500);
        expect(current.rows[0].link).toBe(current.rows[1]);
        expect(current.rows[1]).toBe(first.rows[1]);
        expect(Object.getPrototypeOf(current.rows)).toBe(Array.prototype);
        expect(Object.isFrozen(current.rows)).toBe(true);
        const imported = createState(current).get();
        expect(imported.rows[171].qty).toBe(500);
        expect(imported.rows[0].link).toBe(imported.rows[1]);
    });

    test("refreshes repeated and linked slots in mixed snapshots after address writes", () => {
        type Row = { qty: number; link?: Row };
        const shared = { qty: 1 };
        const rows: Row[] = [
            { qty: 0, link: shared },
            shared,
            { qty: 2 },
            { qty: 3 },
            shared,
            { qty: 5 },
        ];
        const store = createState({ shared, rows });
        const original = store.get();
        const point = store.at("shared", "qty");

        point.set(7);
        const first = store.get();
        expect(first.rows[0].link).toBe(first.shared);
        expect(first.rows[1]).toBe(first.shared);
        expect(first.rows[4]).toBe(first.shared);
        expect(first.rows[3]).toBe(original.rows[3]);
        expect(first.shared.qty).toBe(7);

        point.set(8);
        store.at("rows", 3, "qty").set(10);
        const multiple = store.get();
        expect(multiple.rows[0].link).toBe(multiple.shared);
        expect(multiple.rows[4]).toBe(multiple.shared);
        expect(multiple.shared.qty).toBe(8);
        expect(multiple.rows[3].qty).toBe(10);

        store.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
        });
        point.set(9);
        const rotated = createState(store.get()).get();
        expect(rotated.rows[5].link).toBe(rotated.shared);
        expect(rotated.rows[0]).toBe(rotated.shared);
        expect(rotated.rows[3]).toBe(rotated.shared);
        expect(rotated.shared.qty).toBe(9);
        expect(first.shared.qty).toBe(7);
        expect(original.shared.qty).toBe(1);
    });

    test("marks every array position of a shared row before notifying", () => {
        const row = { qty: 1 };
        const store = createState({
            first: [row, row],
            other: [{ qty: 7 }, row],
        });
        const previous = store.get();
        const reads: ReturnType<typeof store.get>[] = [];
        const address = store.at("first", 0, "qty");
        address.subscribe(() => {
            reads.push(store.get());
        });
        address.set(4);
        const snapshot = reads[0];
        expect(snapshot).toBe(store.get());
        expect(snapshot.first[0].qty).toBe(4);
        expect(snapshot.first[1]).toBe(snapshot.first[0]);
        expect(snapshot.other[1]).toBe(snapshot.first[0]);
        expect(previous.other[1].qty).toBe(1);

        const other = store.at("other", 0, "qty");
        store.updateFields((write) => {
            write(address, 5);
            write(other, 8);
        });
        const afterBatch = store.get();
        expect(afterBatch.first.map((row) => row.qty)).toEqual([5, 5]);
        expect(afterBatch.other.map((row) => row.qty)).toEqual([8, 5]);
        expect(snapshot.other.map((row) => row.qty)).toEqual([7, 4]);
    });

    test("reindexes a moved branch without losing pending edits in its siblings", () => {
        const store = createState({
            moving: [{ qty: 1 }, { qty: 2 }, { qty: 3 }],
            edited: [{ qty: 4 }],
            steady: [{ qty: 5 }],
        });
        const first = store.get();
        store.at("edited", 0, "qty").set(6);
        store.update((draft) => {
            draft.moving.push(draft.moving.shift()!);
        });
        store.update((draft) => {
            draft.moving.pop();
        });
        const second = store.get();
        expect(second.moving.map((row) => row.qty)).toEqual([2, 3]);
        expect(second.edited[0].qty).toBe(6);
        expect(second.steady).toBe(first.steady);
        expect(first.moving.map((row) => row.qty)).toEqual([1, 2, 3]);
        expect(first.edited[0].qty).toBe(4);

        store.at("moving", 0, "qty").set(7);
        const third = store.get();
        expect(third.moving.map((row) => row.qty)).toEqual([7, 3]);
        expect(third.edited).toBe(second.edited);
        expect(third.steady).toBe(first.steady);
        expect(() =>
            store.update((draft) => {
                draft.moving.push({ qty: 9 });
                throw new Error("abort insertion");
            }),
        ).toThrow("abort insertion");
        expect(store.get()).toBe(third);
    });

    test("retires old positions when an aliased dense branch becomes sparse", () => {
        const shared = { qty: 1 };
        const store = createState({
            left: [shared, shared, { qty: 4 }],
            right: [shared, shared],
            stable: [{ qty: 0 }],
        });
        const first = store.get();
        store.update((draft) => {
            delete draft.left[1];
        });
        const sparse = store.get();
        expect(1 in sparse.left).toBe(false);
        expect(sparse.right).toBe(first.right);
        store.at("right", 1, "qty").set(7);
        const last = store.get();
        expect(last.right[0]).toBe(last.left[0]);
        expect(last.right[1]).toBe(last.right[0]);
        expect(last.right[0].qty).toBe(7);
        expect(1 in last.left).toBe(false);
        expect(last.stable).toBe(first.stable);
        expect(first.left[1].qty).toBe(1);
    });

    test("updates positions after a permutation and re-enrolls new duplicates", () => {
        const store = createState({
            rows: [{ qty: 1 }, { qty: 2 }, { qty: 3 }],
        });
        const first = store.get();
        const published = vi.fn();
        const notified = vi.fn();
        store.subscribe(published);
        store.at("rows", 0, "qty").subscribe(notified);
        const revision = store.getRevision!();
        expect(
            store.update((draft) => {
                draft.rows.push(draft.rows.shift()!);
                draft.rows.unshift(draft.rows.pop()!);
            }),
        ).toBe(false);
        expect(store.get()).toBe(first);
        expect(store.getRevision!()).toBe(revision);
        expect(published).not.toHaveBeenCalled();
        expect(notified).not.toHaveBeenCalled();
        store.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
        });
        expect(published).toHaveBeenCalledTimes(1);
        expect(notified).toHaveBeenCalledWith(2);
        const rotated = store.get();
        expect(rotated.rows[2]).toBe(first.rows[0]);
        store.at("rows", 0, "qty").set(7);
        expect(store.get().rows.map((row) => row.qty)).toEqual([7, 3, 1]);
        expect(rotated.rows.map((row) => row.qty)).toEqual([2, 3, 1]);

        store.update((draft) => {
            draft.rows[1] = draft.rows[0];
        });
        const duplicate = store.get();
        expect(duplicate.rows[1]).toBe(duplicate.rows[0]);
        store.at("rows", 1, "qty").set(8);
        const last = store.get();
        expect(last.rows.map((row) => row.qty)).toEqual([8, 8, 1]);
        expect(last.rows[0]).toBe(last.rows[1]);
        expect(duplicate.rows[0].qty).toBe(7);
    });

    test("tracks aliased rows through repeated rotations and a general permutation", () => {
        const shared = { qty: 1 };
        const store = createState({
            rows: [shared, { qty: 2 }, { qty: 3 }, { qty: 4 }],
            mirror: [shared],
        });
        const initial = store.get();
        const rotate = () =>
            store.update((draft) => {
                draft.rows.push(draft.rows.shift()!);
            });
        rotate();
        const first = store.get();
        rotate();
        const second = store.get();
        store.at("mirror", 0, "qty").set(11);
        store.at("rows", 0, "qty").set(31);
        expect(store.get().rows.map((row) => row.qty)).toEqual([31, 4, 11, 2]);
        expect(store.get().rows[2]).toBe(store.get().mirror[0]);

        store.update((draft) => {
            draft.rows.reverse();
        });
        store.get();
        store.at("rows", 2, "qty").set(44);
        expect(store.get().rows.map((row) => row.qty)).toEqual([2, 11, 44, 31]);
        expect(initial.rows.map((row) => row.qty)).toEqual([1, 2, 3, 4]);
        expect(first.rows.map((row) => row.qty)).toEqual([2, 3, 4, 1]);
        expect(second.rows.map((row) => row.qty)).toEqual([3, 4, 1, 2]);
    });

    test.each([false, true])(
        "keeps row identity and history after a borrowed pop (null prototype: %s)",
        (nullPrototype) => {
            const rows = [{ qty: 1 }, { qty: 2 }, { qty: 3 }];
            if (nullPrototype) Object.setPrototypeOf(rows, null);
            const store = createState({ rows });
            const before = store.get();
            const live = store.live().rows[0];

            expect(
                store.update((draft) => {
                    expect(draft.rows.pop).toBe(
                        nullPrototype ? undefined : Array.prototype.pop,
                    );
                    expect(Array.prototype.pop.call(draft.rows).qty).toBe(3);
                }),
            ).toBe(true);
            const shorter = store.get();
            expect(shorter.rows).toHaveLength(2);
            expect(shorter.rows[0]).toBe(before.rows[0]);
            expect(store.live().rows[0]).toBe(live);

            expect(store.at("rows", 0, "qty").set(10)).toBe(true);
            expect(store.get().rows[0].qty).toBe(10);
            expect(live.qty).toBe(10);
            expect(shorter.rows[0].qty).toBe(1);
            expect(before.rows[2].qty).toBe(3);
        },
    );

    test("preserves an actual hole when a deleted tail moves before truncation", () => {
        const store = createState([1, 2, 3, 4, 5].map((qty) => ({ qty })));
        const previous = store.get();
        const live = store.live()[1];

        expect(
            store.update((draft) => {
                delete draft[4];
                expect(draft.shift()?.qty).toBe(1);
                draft.push({ qty: 6 });
                draft.length = 4;
            }),
        ).toBe(true);

        const shifted = store.get();
        expect(shifted).toHaveLength(4);
        expect(Object.hasOwn(shifted, "3")).toBe(false);
        expect(shifted[0]).toBe(previous[1]);
        expect(store.live()[0]).toBe(live);
        expect(store.at(0, "qty").set(22)).toBe(true);
        expect(Object.hasOwn(store.get(), "3")).toBe(false);
        expect(store.get()[0].qty).toBe(22);
        expect(shifted[0].qty).toBe(2);
        expect(previous[4].qty).toBe(5);
    });

    test("drops a rotated position without invalidating the same row in another branch", () => {
        const list = Array.from({ length: 5 }, (_, id) => ({ id, qty: id }));
        const store = createState({ list, other: [list[4]] });
        const live = store.live().list;
        const shared = live[4];
        const initial = store.get();

        expect(
            store.update((draft) => {
                draft.list.push(draft.list.shift()!);
            }),
        ).toBe(true);
        const rotated = store.get();
        expect(rotated.list.map(({ id }) => id)).toEqual([1, 2, 3, 4, 0]);

        expect(
            store.update((draft) => {
                draft.list.splice(3, 1);
            }),
        ).toBe(true);
        const removed = store.get();
        expect(removed.list.map(({ id }) => id)).toEqual([1, 2, 3, 0]);
        expect(store.at("other", 0, "qty").set(70)).toBe(true);
        const edited = store.get();

        expect(edited.list).toBe(removed.list);
        expect(edited.other[0].qty).toBe(70);
        expect(store.live().other[0]).toBe(shared);
        expect(initial.list[4].qty).toBe(4);
        expect(rotated.list[3].qty).toBe(4);
        expect(removed.other[0].qty).toBe(4);
    });

    test("keeps live and historical identities across head removal and subsequent edits", () => {
        const store = createState([{ qty: 0 }, { qty: 1 }, { qty: 2 }]);
        const before = store.get();
        const live = store.live()[1];
        const notices = vi.fn();
        store.subscribe(notices);
        expect(
            store.update((draft) => {
                draft[2].qty += 5;
                draft.shift();
            }),
        ).toBe(true);
        const shorter = store.get();
        expect(shorter.map(({ qty }) => qty)).toEqual([1, 7]);
        expect(shorter[0]).toBe(before[1]);
        expect(store.live()[0]).toBe(live);
        expect(store.at(0, "qty").set(8)).toBe(true);
        expect(store.get().map(({ qty }) => qty)).toEqual([8, 7]);

        expect(() =>
            store.update((draft) => {
                draft.shift();
                throw Error("rollback");
            }),
        ).toThrow("rollback");
        expect(notices).toHaveBeenCalledTimes(2);
        expect(store.live()[0]).toBe(live);
        expect(store.get().map(({ qty }) => qty)).toEqual([8, 7]);
        expect(shorter.map(({ qty }) => qty)).toEqual([1, 7]);
        expect(before.map(({ qty }) => qty)).toEqual([0, 1, 2]);
    });

    test("refreshes every occurrence of a duplicate after trimming a list", () => {
        const shared = { qty: 6 };
        const store = createState({
            list: [{ qty: 0 }, { qty: 1 }, shared, { qty: 2 }, shared],
            other: [shared],
        });
        const before = store.get();
        expect(
            store.update((draft) => {
                draft.list.shift();
            }),
        ).toBe(true);
        const trimmed = store.get();
        const first = vi.fn();
        const second = vi.fn();
        const stopFirst = store.at("list", 1, "qty").subscribe(first);
        const stopSecond = store.at("list", 3, "qty").subscribe(second);
        expect(store.at("other", 0, "qty").set(91)).toBe(true);

        const edited = store.get();
        expect(edited.list.map(({ qty }) => qty)).toEqual([1, 91, 2, 91]);
        expect(edited.list[1]).toBe(edited.list[3]);
        expect(edited.list[1]).toBe(edited.other[0]);
        expect(trimmed.list[1].qty).toBe(6);
        expect(before.list[4].qty).toBe(6);
        expect(first).toHaveBeenCalledTimes(1);
        expect(first).toHaveBeenCalledWith(91);
        expect(second).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledWith(91);
        stopFirst();
        stopSecond();
    });

    test("keeps the verified rows when a later retained row becomes a graph", () => {
        type Row = { qty: number; link?: { first: Row; self: Row } };
        const rows: Row[] = Array.from({ length: 5 }, (_, qty) => ({ qty }));
        const store = createState({ mirror: [rows[3]], rows });
        const before = store.get();
        expect(
            store.update((draft) => {
                draft.rows.shift();
                const row = draft.rows[2];
                row.link = { first: draft.rows[0], self: row };
            }),
        ).toBe(true);
        const after = store.get();

        expect(after.rows.map(({ qty }) => qty)).toEqual([1, 2, 3, 4]);
        expect(after.rows[0]).toBe(before.rows[1]);
        expect(after.rows[1]).toBe(before.rows[2]);
        expect(after.rows[2]).toBe(after.mirror[0]);
        expect(after.rows[2].link?.first).toBe(after.rows[0]);
        expect(after.rows[2].link?.self).toBe(after.rows[2]);
        expect(before.rows[3].link).toBeUndefined();
        expect(store.at("rows", 0, "qty").set(100)).toBe(true);
        expect(store.get().rows[2].link?.first.qty).toBe(100);
        expect(after.rows[0].qty).toBe(1);
    });

    test("reuses a retained shorter snapshot after repeated tail edits", () => {
        const shared = { qty: 1 };
        const rows = [shared, { qty: 2 }];
        const store = createState({ rows, alias: rows, mirror: [shared] });
        const first = store.get();
        const live = store.live().rows[0];
        const subscriber = vi.fn();
        const stop = store.subscribe(subscriber);
        const append = () =>
            store.update((draft) => {
                draft.rows.push(draft.rows[0]);
            });
        const remove = () =>
            store.update((draft) => {
                draft.rows.pop();
            });

        append();
        store.get();
        remove();
        const shorter = store.get();
        append();
        const longer = store.get();
        expect(longer.rows[2]).toBe(longer.rows[0]);
        remove();
        const restored = store.get();

        expect(restored.rows).toBe(shorter.rows);
        expect(restored.rows).toBe(restored.alias);
        expect(restored.rows[0]).toBe(restored.mirror[0]);
        expect(Object.isFrozen(restored.rows)).toBe(true);
        expect(Reflect.set(restored.rows, 0, { qty: 6 })).toBe(false);
        expect(store.live().rows[0]).toBe(live);
        expect(store.at("mirror", 0, "qty").set(10)).toBe(true);
        expect(store.get().rows[0]).toBe(store.get().mirror[0]);
        expect(live.qty).toBe(10);
        expect(first.rows[0].qty).toBe(1);
        expect(shorter.rows[0].qty).toBe(1);
        expect(longer.rows).toHaveLength(3);
        expect(subscriber).toHaveBeenCalledTimes(5);
        stop();
    });

    test("publishes a changed prefix instead of restoring an older shorter snapshot", () => {
        const store = createState([{ qty: 1 }, { qty: 2 }]);
        const append = () =>
            store.update((draft) => {
                draft.push({ qty: 3 });
            });
        const remove = () =>
            store.update((draft) => {
                draft.pop();
            });

        store.get();
        append();
        store.get();
        remove();
        const shorter = store.get();
        append();
        store.get();
        expect(store.at(0, "qty").set(10)).toBe(true);
        const edited = store.get();
        remove();
        const current = store.get();

        expect(current).not.toBe(shorter);
        expect(current.map(({ qty }) => qty)).toEqual([10, 2]);
        expect(edited.map(({ qty }) => qty)).toEqual([10, 2, 3]);
        expect(shorter.map(({ qty }) => qty)).toEqual([1, 2]);
    });

    test("keeps the one-hole proof consistent through rotations and address edits", () => {
        const rows = [{ qty: 1 }, { qty: 2 }, { qty: 3 }, { qty: 4 }];
        delete rows[2];
        const store = createState({ rows, alias: rows });
        const before = store.get();
        const held = store.live().rows[1];
        for (const gap of [1, 0, -1]) {
            expect(
                store.update((draft) => {
                    draft.rows.push(draft.rows.shift()!);
                }),
            ).toBe(true);
            const current = store.get();
            expect(current.rows).toBe(current.alias);
            expect(current.rows).toHaveLength(4);
            for (let i = 0; i < current.rows.length; i++) {
                expect(Object.hasOwn(current.rows, i)).toBe(i !== gap);
                expect(Object.hasOwn(store.live().rows, i)).toBe(i !== gap);
            }
        }

        expect(store.live().rows[2]).toBe(held);
        expect(store.at("alias", 2, "qty").set(20)).toBe(true);
        expect(store.get().rows[2]?.qty).toBe(20);
        expect(before.rows[1]?.qty).toBe(2);
        expect(Object.hasOwn(before.rows, 2)).toBe(false);
    });

    test("copies a sparse draft without invoking inherited index or species hooks", () => {
        const rows = Array.from({ length: 4097 }, (_, qty) => ({ qty }));
        const gap = 4089;
        delete rows[gap];
        const store = createState({ rows });
        const initial = store.get();
        const prototypeLength = Array.prototype.length;
        const species = Object.getOwnPropertyDescriptor(Array, Symbol.species)!;
        let indexedCalls = 0;
        let speciesCalls = 0;
        try {
            Object.defineProperty(Array.prototype, gap, {
                configurable: true,
                get() {
                    indexedCalls++;
                    throw new Error("unexpected inherited index read");
                },
            });
            store.update((draft) => {
                draft.rows[rows.length] = { qty: 98 };
            });
        } finally {
            Reflect.deleteProperty(Array.prototype, gap);
            Array.prototype.length = prototypeLength;
        }

        try {
            Object.defineProperty(Array, Symbol.species, {
                configurable: true,
                get() {
                    speciesCalls++;
                    throw new Error("unexpected species read");
                },
            });
            store.update((draft) => {
                draft.rows[rows.length + 1] = { qty: 99 };
            });
        } finally {
            Object.defineProperty(Array, Symbol.species, species);
        }

        expect(indexedCalls).toBe(0);
        expect(speciesCalls).toBe(0);
        expect(Object.hasOwn(initial.rows, gap)).toBe(false);
        const current = store.get();
        expect(Object.hasOwn(current.rows, gap)).toBe(false);
        expect(current.rows[rows.length].qty).toBe(98);
        expect(current.rows[rows.length + 1].qty).toBe(99);
    });

    test.each([false, true])(
        "keeps a hole before a cyclic entry when reimporting a snapshot (null prototype: %s)",
        (nullPrototype) => {
            const first = { qty: 1 };
            const rows: unknown[] = [first, undefined, undefined, first];
            delete rows[1];
            const nested = { rows, first };
            rows[2] = nested;
            if (nullPrototype) Object.setPrototypeOf(rows, null);
            const store = createState({ rows, first, nested });
            const live = store.live().rows[0];
            const old = store.get();

            for (const version of [old, createState(old).get()]) {
                expect(version.rows).toHaveLength(4);
                expect(Object.hasOwn(version.rows, 1)).toBe(false);
                expect(Object.getPrototypeOf(version.rows)).toBe(
                    nullPrototype ? null : Array.prototype,
                );
                expect(version.rows[0]).toBe(version.first);
                expect(version.rows[2]).toBe(version.nested);
                expect(version.rows[3]).toBe(version.first);
                expect(version.nested.rows).toBe(version.rows);
                expect(Reflect.set(version.rows, 1, 10)).toBe(false);
            }

            expect(store.at("first", "qty").set(10)).toBe(true);
            const updated = store.get();
            expect(Object.hasOwn(updated.rows, 1)).toBe(false);
            expect(updated.nested.rows).toBe(updated.rows);
            expect(updated.rows[3]).toBe(updated.first);
            expect(updated.first.qty).toBe(10);
            expect(store.live().rows[0]).toBe(live);
            expect(old.first.qty).toBe(1);
        },
    );

    test.each([false, true])(
        "keeps hidden indexes and symbols through draft copying and snapshot reimport (null prototype: %s)",
        (nullPrototype) => {
            const label = Symbol("label");
            const first = { qty: 2 };
            const rows: unknown[] = [first, undefined, undefined, first];
            delete rows[1];
            const nested = { first, rows };
            rows[2] = nested;
            Object.defineProperty(rows, "0", { enumerable: false });
            Object.defineProperty(rows, label, { value: nested });
            if (nullPrototype) Object.setPrototypeOf(rows, null);
            const store = createState({ rows, first, nested });
            const before = store.get();
            const live = store.live().first;

            expect(
                store.update((draft) => {
                    Array.prototype.push.call(draft.rows, draft.nested);
                    expect(
                        Object.getOwnPropertyDescriptor(draft.rows, "0")
                            ?.enumerable,
                    ).toBe(false);
                    expect(
                        Object.getOwnPropertyDescriptor(draft.rows, label)
                            ?.enumerable,
                    ).toBe(false);
                    expect(draft.rows[4]).toBe(draft.nested);
                }),
            ).toBe(true);

            const current = store.get();
            const imported = createState(current).get();
            for (const view of [current, imported]) {
                expect(Reflect.ownKeys(view.rows)).toEqual([
                    "0",
                    "2",
                    "3",
                    "4",
                    "length",
                    label,
                ]);
                expect(Object.hasOwn(view.rows, 1)).toBe(false);
                expect(view.rows[0]).toBe(view.first);
                expect(view.rows[4]).toBe(view.nested);
                expect(view.nested.rows).toBe(view.rows);
                for (const key of ["0", label]) {
                    expect(
                        Object.getOwnPropertyDescriptor(view.rows, key),
                    ).toMatchObject({
                        enumerable: false,
                        configurable: false,
                        writable: false,
                    });
                }
            }
            expect(store.live().first).toBe(live);
            expect(before.rows).toHaveLength(4);
        },
    );

    test.each([false, true])(
        "preserves two hidden slots before a snapshot separates its backing (null prototype: %s)",
        (nullPrototype) => {
            const first = { qty: 1 };
            const rows: unknown[] = [first, first, undefined, undefined];
            delete rows[2];
            const nested = { first, rows };
            rows[3] = nested;
            for (const key of ["0", "1"])
                Object.defineProperty(rows, key, { enumerable: false });
            if (nullPrototype) Object.setPrototypeOf(rows, null);

            const store = createState({ rows, first, nested });
            const before = store.get();
            expect(
                store.update((draft) => {
                    Array.prototype.push.call(draft.rows, draft.nested);
                    draft.first.qty = 8;
                }),
            ).toBe(true);
            const after = store.get();

            for (const version of [before, after]) {
                const imported = createState(version).get();
                const expectedQuantity = version === before ? 1 : 8;
                for (const view of [version, imported]) {
                    expect(Object.hasOwn(view.rows, "2")).toBe(false);
                    expect(view.rows[0]).toBe(view.rows[1]);
                    expect(view.rows[0]).toBe(view.first);
                    expect(view.first.qty).toBe(expectedQuantity);
                    expect(view.rows[3]).toBe(view.nested);
                    expect(view.nested.rows).toBe(view.rows);
                    for (const key of ["0", "1"])
                        expect(
                            Object.getOwnPropertyDescriptor(view.rows, key),
                        ).toMatchObject({
                            enumerable: false,
                            configurable: false,
                            writable: false,
                        });
                }
            }
        },
    );

    test("projects a scalar slot changed before a mixed-array rotation", () => {
        const store = createState([{ qty: 1 }, 2, { qty: 3 }]);
        const first = store.get();
        expect(store.at(1).set(22)).toBe(true);
        expect(store.update((draft) => draft.unshift(draft.pop()!))).toBe(true);

        const next = store.get();
        expect(next[0]).toBe(first[2]);
        expect(next[1]).toBe(first[0]);
        expect(next[2]).toBe(22);
        expect(store.live()[2]).toBe(22);
        expect(first[1]).toBe(2);
    });

    test("rejects a false rotation when the application replaces Object.is", () => {
        const store = createState([1, 2, 3, 4].map((id) => ({ id })));
        const previous = store.get();
        store.update((draft) => {
            const [a, b, c, d] = draft;
            draft[0] = b;
            draft[1] = a;
            draft[2] = d;
            draft[3] = c;
        });

        const same = Object.is;
        let next: ReturnType<typeof store.get>;
        try {
            Object.is = () => true;
            next = store.get();
        } finally {
            Object.is = same;
        }
        expect(next.map(({ id }) => id)).toEqual([2, 1, 4, 3]);
        expect(next[1]).toBe(previous[0]);
    });

    test.each([
        ["append", false],
        ["remove", false],
        ["append", true],
        ["remove", true],
    ] as const)(
        "keeps address positions after a reorder and %s with replaced Object.is (null prototype: %s)",
        (operation, nullPrototype) => {
            const rows = [{ qty: 1 }, { qty: 2 }, { qty: 3 }];
            if (nullPrototype) Object.setPrototypeOf(rows, null);
            const store = createState({ rows });
            const previous = store.get();
            const live = store.live().rows[1];
            const subscriber = vi.fn();
            const unsubscribe = store.subscribe(subscriber);

            store.update((draft) => {
                const first = draft.rows[0];
                draft.rows[0] = draft.rows[1];
                draft.rows[1] = first;
                if (operation === "append") {
                    Array.prototype.push.call(draft.rows, { qty: 4 });
                } else {
                    Array.prototype.pop.call(draft.rows);
                }
            });

            const same = Object.is;
            let reordered: ReturnType<typeof store.get>;
            try {
                Object.is = () => true;
                reordered = store.get();
            } finally {
                Object.is = same;
            }
            const expected = operation === "append" ? [2, 1, 3, 4] : [2, 1];
            expect(Array.from(reordered.rows, ({ qty }) => qty)).toEqual(
                expected,
            );
            expect(store.live().rows[0]).toBe(live);

            expect(store.at("rows", 0, "qty").set(20)).toBe(true);
            expect(subscriber).toHaveBeenCalledTimes(2);
            expect(live.qty).toBe(20);
            expect(previous.rows[1].qty).toBe(2);
            expect(reordered.rows[0].qty).toBe(2);
            expect(Array.from(store.get().rows, ({ qty }) => qty)).toEqual([
                20,
                ...expected.slice(1),
            ]);
            unsubscribe();
        },
    );

    test("keeps a pending edit when a rotation sees a replaced Set size getter", () => {
        const store = createState([1, 2, 3, 4].map((qty) => ({ qty })));
        const previous = store.get();
        expect(store.at(1, "qty").set(22)).toBe(true);
        store.update((draft) => {
            draft.push(draft.shift()!);
        });

        const size = Object.getOwnPropertyDescriptor(Set.prototype, "size")!;
        let next: ReturnType<typeof store.get>;
        try {
            Object.defineProperty(Set.prototype, "size", {
                configurable: true,
                get: () => 0,
            });
            next = store.get();
        } finally {
            Object.defineProperty(Set.prototype, "size", size);
        }
        expect(next.map(({ qty }) => qty)).toEqual([22, 3, 4, 1]);
        expect(next[1]).toBe(previous[2]);
        expect(previous[1].qty).toBe(2);
    });

    test("publishes an address edit when the Set size getter reports zero", () => {
        const store = createState([{ qty: 1 }, { qty: 2 }]);
        const previous = store.get();
        expect(store.at(0, "qty").set(5)).toBe(true);

        const size = Object.getOwnPropertyDescriptor(Set.prototype, "size")!;
        let snapshot: ReturnType<typeof store.get>;
        try {
            Object.defineProperty(Set.prototype, "size", {
                configurable: true,
                get: () => 0,
            });
            snapshot = store.get();
        } finally {
            Object.defineProperty(Set.prototype, "size", size);
        }

        expect(snapshot[0].qty).toBe(5);
        expect(snapshot[1]).toBe(previous[1]);
        expect(previous[0].qty).toBe(1);
        expect(store.get()).toBe(snapshot);
    });

    test("publishes one shared row across cached and resized arrays under a replaced Set size getter", () => {
        const shared = { qty: 1 };
        const store = createState({
            rows: [shared, { qty: 2 }],
            mirror: [shared],
        });
        const previous = store.get();
        expect(store.at("mirror", 0, "qty").set(5)).toBe(true);
        store.update((draft) => {
            draft.rows.push({ qty: 3 });
        });

        const size = Object.getOwnPropertyDescriptor(Set.prototype, "size")!;
        let snapshot: ReturnType<typeof store.get>;
        try {
            Object.defineProperty(Set.prototype, "size", {
                configurable: true,
                get: () => 0,
            });
            snapshot = store.get();
        } finally {
            Object.defineProperty(Set.prototype, "size", size);
        }

        expect(snapshot.rows.map(({ qty }) => qty)).toEqual([5, 2, 3]);
        expect(snapshot.mirror[0]).toBe(snapshot.rows[0]);
        expect(previous.mirror[0]).toBe(previous.rows[0]);
        expect(previous.rows[0].qty).toBe(1);
    });

    test("keeps shared positions when one of two rotated arrays rebuilds", () => {
        const shared = { qty: 1 };
        const store = createState({
            rows: [{ qty: 2 }, { qty: 3 }, shared],
            other: [shared, 0],
        });
        const first = store.get();
        expect(first.rows[2]).toBe(first.other[0]);
        store.update((draft) => {
            draft.rows.push(draft.rows.shift()!);
            draft.other.unshift(draft.other.pop()!);
        });
        const rotated = store.get();
        expect(rotated.rows[1]).toBe(rotated.other[1]);
        expect(store.at("rows", 1, "qty").set(7)).toBe(true);

        const next = store.get();
        expect(next.rows[1].qty).toBe(7);
        expect(next.rows[1]).toBe(next.other[1]);
        expect(rotated.rows[1].qty).toBe(1);
        expect(first.rows[2].qty).toBe(1);
    });

    test("keeps shared row positions and scalar edits across append and pop", () => {
        const store = createState({
            rows: [{ qty: 1 }, 0],
            other: [{ qty: 2 }],
        });
        const first = store.get();
        expect(store.at("rows", 1).set(7)).toBe(true);
        store.update((draft) => draft.rows.push(draft.other[0]));
        const added = store.get();
        expect(added.rows[1]).toBe(7);
        expect(added.rows[2]).toBe(added.other[0]);
        expect(first.rows[1]).toBe(0);

        expect(store.at("other", 0, "qty").set(3)).toBe(true);
        const changed = store.get();
        expect(changed.rows[2]).toBe(changed.other[0]);
        expect(changed.other[0].qty).toBe(3);
        store.update((draft) => draft.rows.pop());
        const removed = store.get();
        expect(removed.rows).toHaveLength(2);

        expect(store.at("other", 0, "qty").set(4)).toBe(true);
        const next = store.get();
        expect(next.rows).toBe(removed.rows);
        expect(next.other[0].qty).toBe(4);
        expect(added.other[0].qty).toBe(2);
    });

    test("projects an edited row during a permutation and reuses untouched versions", () => {
        const store = createState([{ qty: 1 }, { qty: 2 }, { qty: 3 }]);
        const previous = store.get();
        const live = store.live()[1];
        const first = store.at(0, "qty");
        const published = vi.fn();
        first.subscribe(published);

        store.update((draft) => {
            draft[1].qty = 8;
            draft.push(draft.shift()!);
        });
        const rotated = store.get();
        expect(rotated.map((row) => row.qty)).toEqual([8, 3, 1]);
        expect(rotated[1]).toBe(previous[2]);
        expect(rotated[2]).toBe(previous[0]);
        expect(previous[1].qty).toBe(2);
        expect(store.live()[0]).toBe(live);
        expect(published).toHaveBeenCalledWith(8);

        expect(first.set(9)).toBe(true);
        expect(store.get().map((row) => row.qty)).toEqual([9, 3, 1]);
        expect(rotated[0].qty).toBe(8);
    });

    test("finishes projection and restores indexed aliases after a late duplicate", () => {
        const store = createState([
            { qty: 1 },
            { qty: 2 },
            { qty: 3 },
            { qty: 4 },
        ]);
        const previous = store.get();
        store.update((draft) => {
            draft.push(draft.shift()!);
            draft[3] = draft[0];
        });
        const duplicate = store.get();
        expect(duplicate.map((row) => row.qty)).toEqual([2, 3, 4, 2]);
        expect(duplicate[3]).toBe(duplicate[0]);
        expect(duplicate[1]).toBe(previous[2]);

        expect(store.at(3, "qty").set(9)).toBe(true);
        const updated = store.get();
        expect(updated.map((row) => row.qty)).toEqual([9, 3, 4, 9]);
        expect(updated[3]).toBe(updated[0]);
        expect(duplicate[3].qty).toBe(2);
        expect(previous.map((row) => row.qty)).toEqual([1, 2, 3, 4]);
    });

    test("distinguishes a leading hole from an explicit undefined slot", () => {
        const slots: (number | undefined)[] = new Array(3);
        slots[2] = 2;
        const store = createState({ slots });
        const first = store.get();
        expect(Object.hasOwn(first.slots, "0")).toBe(false);

        expect(
            store.update((draft) => {
                draft.slots[0] = undefined;
            }),
        ).toBe(true);
        const filled = store.get();
        expect(Object.hasOwn(filled.slots, "0")).toBe(true);
        expect(filled.slots[0]).toBeUndefined();
        expect(Object.hasOwn(first.slots, "0")).toBe(false);

        expect(
            store.update((draft) => {
                delete draft.slots[0];
            }),
        ).toBe(true);
        expect(Object.hasOwn(store.get().slots, "0")).toBe(false);
        expect(Object.hasOwn(filled.slots, "0")).toBe(true);
    });

    test("replaces a dense patch with the graph path when an entry gains a cycle", () => {
        type Row = { qty: number; parent?: Row[] };
        const store = createState({ rows: [{ qty: 1 }, { qty: 2 }] as Row[] });
        const first = store.get();
        expect(store.at("rows", 0, "qty").set(5)).toBe(true);
        store.update((draft) => {
            draft.rows[0].parent = draft.rows;
        });
        const linked = store.get();
        expect(linked.rows[0].parent).toBe(linked.rows);
        expect(linked.rows[0].qty).toBe(5);
        store.at("rows", 0, "qty").set(9);
        const current = store.get();
        expect(current.rows[0].parent).toBe(current.rows);
        expect(current.rows[0].qty).toBe(9);
        expect(linked.rows[0].parent).toBe(linked.rows);
        expect(linked.rows[0].qty).toBe(5);
        expect(first.rows[0].qty).toBe(1);
        expect(first.rows[0].parent).toBeUndefined();
    });

    test("preserves native cycles and shared byte storage across historical versions", () => {
        const key = { qty: 1 };
        const bytes = new Uint8Array([3, 4]);
        const map = new Map<object, unknown>();
        map.set(key, map);
        const store = createState({
            key,
            bytes,
            view: new DataView(bytes.buffer),
            map,
            set: new Set([key]),
            date: new Date(0),
        });
        const older = store.get();
        expect(older.map.get(older.key)).toBe(older.map);
        expect([...older.set][0]).toBe(older.key);
        expect(older.bytes.buffer).toBe(older.view.buffer);
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        expect(() => older.view.setUint8(0, 1)).toThrow(/read-only/);
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        expect(() => older.date.setTime(10)).toThrow(/read-only/);
        expect(() => (older.set as Set<object>).add({})).toThrow(/read-only/);
        expect(() => (older.map as Map<object, unknown>).clear()).toThrow(
            /read-only/,
        );
        store.update((draft) => {
            draft.key.qty = 9;
            draft.view.setUint8(1, 8);
            draft.date.setTime(20);
        });
        const current = store.get();
        expect(current.key.qty).toBe(9);
        expect(current.map.get(current.key)).toBe(current.map);
        expect(current.bytes.buffer).toBe(current.view.buffer);
        expect(current.bytes[1]).toBe(8);
        expect(current.date.getTime()).toBe(20);
        expect(older.key.qty).toBe(1);
        expect(older.bytes[1]).toBe(4);
        expect(older.date.getTime()).toBe(0);
    });

    test("keeps sparse slots, own keys and null prototypes", () => {
        const symbol = Symbol("tag");
        const sparse = new Array<unknown>(3);
        sparse[2] = sparse;
        Object.defineProperty(sparse, symbol, { value: 12, enumerable: false });
        const record = Object.assign(Object.create(null), { id: 2 }) as {
            id: number;
        };
        const store = createState({ sparse, record });
        const version = store.get();
        expect(0 in version.sparse).toBe(false);
        expect(version.sparse[2]).toBe(version.sparse);
        expect(Object.keys(version.sparse)).toEqual(["2"]);
        expect(
            Object.getOwnPropertyDescriptor(version.sparse, symbol)?.value,
        ).toBe(12);
        expect(Object.getPrototypeOf(version.record)).toBeNull();
        expect(store.get("record", "id")).toBe(2);
    });
});

test("addressed published leaves preserve snapshot identity through role changes and reimport", () => {
    type Row = { id: number; parent?: { id: number } };
    const state = createState({ rows: [{ id: 1 } as Row, { id: 2 } as Row] });
    const first = state.get();
    const held = state.get("rows", 0)!;
    expect(held).toBe(first.rows[0]);
    state.at("rows", 1, "id").set(3);
    expect(state.get("rows", 0)).toBe(held);
    state.update((d) => {
        d.rows[0].parent = d.rows[1];
    });
    const expanded = state.get("rows", 0)!;
    expect(expanded.parent!.id).toBe(3);
    state.at("rows", 1, "id").set(4);
    expect(expanded.parent!.id).toBe(3);
    expect(state.get("rows", 0)!.parent!.id).toBe(4);
    expect(held).toEqual({ id: 1 });
    const lookup = createState({ row: held, refs: new Map([[held, "kept"]]) });
    const copy = lookup.get();
    expect(copy.refs.get(copy.row)).toBe("kept");
});

test("sliding snapshots reuse surviving rows and track duplicate tails across other branches", () => {
    type Row = { n: number; child?: { n: number } };
    const shared = { n: 9 };
    const store = createState({
        rows: [{ n: 1 }, { n: 2 }, { n: 3 }, shared] as Row[],
        mirror: [shared],
    });
    let old = store.get();
    for (let n = 0; n < 12; n++) {
        store.update((d) => {
            d.rows.shift();
            d.rows.push(n % 3 === 0 ? d.mirror[0] : { n: 100 + n });
        });
        const next = store.get();
        expect(next.rows.slice(0, -1)).toEqual(old.rows.slice(1));
        next.rows
            .slice(0, -1)
            .forEach((row, i) => expect(row).toBe(old.rows[i + 1]));
        if (n % 3 === 0) expect(next.rows[3]).toBe(next.mirror[0]);
        const remembered = old.rows.map((r) => r.n);
        store.at("mirror", 0, "n").set(n + 20);
        for (let i = 0; i < 4; i++)
            if (next.rows[i] === next.mirror[0]) {
                expect(store.get().rows[i]).toBe(store.get().mirror[0]);
                expect(store.get().rows[i].n).toBe(n + 20);
            }
        expect(old.rows.map((r) => r.n)).toEqual(remembered);
        old = store.get();
    }
    store.update((d) => {
        d.rows.shift();
        d.rows.push({ n: 50, child: d.mirror[0] });
    });
    const composite = store.get();
    expect(composite.rows[3].child).toBe(composite.mirror[0]);
    store.at("mirror", 0, "n").set(90);
    expect(store.get().rows[3].child!.n).toBe(90);
    expect(composite.rows[3].child!.n).toBe(31);
});

test("sliding a window after an unread scalar change preserves the edit and earlier snapshot", () => {
    const store = createState([{ n: 1 }, { n: 2 }, { n: 3 }, { n: 4 }]);
    const old = store.get();
    store.at(2, "n").set(19);
    store.update((d) => {
        d.shift();
        d.push({ n: 5 });
    });
    const next = store.get();
    expect(next.map((r) => r.n)).toEqual([2, 19, 4, 5]);
    expect(next[2]).toBe(old[3]);
    store.at(3, "n").set(21);
    expect(store.get().map((r) => r.n)).toEqual([2, 19, 4, 21]);
    expect(next[3].n).toBe(5);
    expect(old[2].n).toBe(3);
});

test("a scalar root publication preserves unchanged composite branches, aliases and descriptors", () => {
    const key = Symbol("left");
    const shared = { items: [{ n: 1 }, { n: 2 }] };
    const source = { status: 0, queue: shared, [key]: shared };
    Object.defineProperty(source, key, { value: shared, enumerable: false });
    const state = createState(source);
    const previous = state.get();
    state.at("status").set(1);
    const current = state.get();
    expect(current.status).toBe(1);
    expect(current.queue).toBe(previous.queue);
    expect(current[key]).toBe(current.queue);
    expect(Object.getOwnPropertyDescriptor(current, key)!.enumerable).toBe(
        false,
    );
    expect(previous.status).toBe(0);
    state.at("queue", "items", 0, "n").set(9);
    state.at("status").set(2);
    const later = state.get();
    expect(later.queue.items[0].n).toBe(9);
    expect(later[key]).toBe(later.queue);
    expect(current.queue.items[0].n).toBe(1);
    expect(createState(later).get()[key].items[0].n).toBe(9);
});

test("root backedges introduced through collections always follow the corresponding version", () => {
    type Root = {
        status: number;
        links: Map<string, Root>;
        child: { roots: Set<Root> };
    };
    const initial: Root = {
        status: 0,
        links: new Map(),
        child: { roots: new Set() },
    };
    const s = createState(initial);
    const first = s.get();
    s.at("status").set(1);
    const independent = s.get();
    s.update((d) => {
        d.links.set("self", d);
        d.child.roots.add(d);
    });
    const linked = s.get();
    expect(linked.links.get("self")).toBe(linked);
    s.at("status").set(2);
    const after = s.get();
    expect(after.links.get("self")).toBe(after);
    expect(Array.from(after.child.roots)[0]).toBe(after);
    expect(linked.links.get("self")!.status).toBe(1);
    expect(first.links.size).toBe(0);
    expect(independent.child.roots.size).toBe(0);
    s.set(initial);
    expect(s.get().links.size).toBe(0);
});

test("scalar publication on a root already linked to itself when first observed remains cyclic", () => {
    type Item = { version: number; children: { parent?: Item }[] };
    const item: Item = { version: 0, children: [{}] };
    item.children[0].parent = item;
    const s = createState(item);
    const first = s.get();
    s.at("version").set(1);
    const next = s.get();
    expect(next.children[0].parent).toBe(next);
    expect(first.children[0].parent).toBe(first);
    expect(first.version).toBe(0);
});

test("scalar collection versions survive unrelated nested changes, rollback and reimport", () => {
    const key = Symbol("file");
    const state = createState({
        control: { n: 0 },
        map: new Map([[key, 1]]),
        set: new Set([NaN]),
    });
    const first = state.get();
    state.at("control", "n").set(1);
    const second = state.get();
    expect(second.map).toBe(first.map);
    expect(second.set).toBe(first.set);
    expect(() => Map.prototype.set.call(first.map, key, 100)).toThrow();
    expect(() => (first.set as Set<number>).add(5)).toThrow();
    expect(() =>
        state.update((d) => {
            d.map.clear();
            d.set.clear();
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(state.get()).toBe(second);
    state.update((d) => {
        d.map.set(key, 2);
        d.set.delete(NaN);
    });
    const third = state.get();
    expect(third.map.get(key)).toBe(2);
    expect(third.set.size).toBe(0);
    expect(first.map.get(key)).toBe(1);
    expect(first.set.has(NaN)).toBe(true);
    const copy = createState({ old: first.map, alias: first.map });
    expect(copy.get().old).toBe(copy.get().alias);
    expect(copy.get().old.get(key)).toBe(1);
});

test("collection keys, values and members observe aliased child revisions", () => {
    type Row = { n: number };
    const state = createState({
        row: { n: 0 },
        keys: new Map<Row | string, number>([["a", 1]]),
        values: new Map<string, Row | number>([["a", 1]]),
        members: new Set<Row | string>(["a"]),
    });
    const scalar = state.get();
    state.update((d) => {
        d.keys.set(d.row, 2);
        d.values.set("row", d.row);
        d.members.add(d.row);
    });
    const withRow = state.get();
    state.at("row", "n").set(3);
    const changed = state.get();
    expect(withRow.row.n).toBe(0);
    expect(changed.row.n).toBe(3);
    expect(changed.keys.get(changed.row)).toBe(2);
    expect(changed.values.get("row")).toBe(changed.row);
    expect(changed.members.has(changed.row)).toBe(true);
    expect(withRow.members.has(withRow.row)).toBe(true);
    expect(scalar.members.size).toBe(1);
});

test("dense primitive histories retain own slots and aliases when changing representation", () => {
    type Item = number | undefined | { n: number };
    const source: Item[] = [-0, undefined, NaN, 4];
    Object.setPrototypeOf(source, null);
    const store = createState({ a: source, b: source, row: { n: 1 } });
    const first = store.get();
    expect(first.a).toBe(first.b);
    expect(Object.getPrototypeOf(first.a)).toBeNull();
    expect(Object.hasOwn(first.a, 1)).toBe(true);
    expect(Object.is(first.a[0], -0)).toBe(true);
    expect(Object.isFrozen(first.a)).toBe(true);
    store.update((d) => {
        d.a[3] = d.row;
    });
    const second = store.get();
    expect(second.a[3]).toBe(second.row);
    store.at("row", "n").set(2);
    expect((store.get().b[3] as { n: number }).n).toBe(2);
    expect((second.b[3] as { n: number }).n).toBe(1);
    store.update((d) => {
        delete d.a[1];
        d.a[3] = 9;
    });
    expect(Object.hasOwn(store.get().a, 1)).toBe(false);
    store.update((d) => {
        d.a[1] = undefined;
    });
    expect(Object.hasOwn(store.get().a, 1)).toBe(true);
    expect(first.b[3]).toBe(4);
});

test("addressed native leaves reuse the current public version and refresh after byte and Map writes", () => {
    const buffer = new ArrayBuffer(16);
    const store = createState({
        buffer,
        bytes: new Uint8Array(buffer),
        when: new Date(4),
        scores: new Map([["a", 1]]),
        ids: new Set(["a"]),
        other: { n: 0 },
    });
    const first = store.get();
    expect(store.get("scores")).toBe(first.scores);
    expect(store.get("ids")).toBe(first.ids);
    expect(store.get("when")).toBe(first.when);
    expect(store.get("bytes", "buffer")).toBe(first.buffer);
    store.update((d) => {
        d.bytes[1] = 9;
    });
    store.update((d) => {
        d.scores.set("a", 5);
    });
    expect(store.get("scores")!.get("a")).toBe(5);
    const next = store.get();
    expect(store.get("buffer")).toBe(next.buffer);
    expect(next.bytes[1]).toBe(9);
    expect(first.bytes[1]).toBe(0);
    expect(first.scores.get("a")).toBe(1);
    expect(() => (store.get("ids") as Set<string>).clear()).toThrow();
});

test("reuses unchanged file versions and refreshes aliases of changed scalar metadata", () => {
    const symbol = Symbol("metadata");
    const shared = { bytes: 8 };
    const files = [0, 1, 2, 3].map((id) => {
        const file = {
            id,
            sent: 0,
            info: id < 2 ? shared : { bytes: 8 },
            [symbol]: shared,
        };
        Object.defineProperty(file, symbol, { enumerable: false });
        return file;
    });
    const state = createState({ files });
    const sent = state.at("files", 2, "sent");
    const old = state.get();
    sent.set(1);
    const seeded = state.get();
    sent.set(2);
    const next = state.get();
    expect(next.files[0]).toBe(seeded.files[0]);
    expect(next.files[2]).not.toBe(seeded.files[2]);
    expect(old.files[2].sent).toBe(0);
    expect(seeded.files[2].sent).toBe(1);
    state.at("files", 0, "info", "bytes").set(12);
    const edited = state.get();
    for (const file of edited.files) {
        expect(file[symbol]).toBe(edited.files[0].info);
        expect(Object.getOwnPropertyDescriptor(file, symbol)?.enumerable).toBe(
            false,
        );
    }
    expect(edited.files[1].info.bytes).toBe(12);
    expect(next.files[1].info.bytes).toBe(8);
    expect(
        Reflect.defineProperty(edited.files[0].info, "bytes", { value: 22 }),
    ).toBe(false);
    expect(edited.files[0].info.bytes).toBe(12);
    state.update((d) => {
        d.files[0].info = d.files[3].info;
    });
    const structural = state.get();
    expect(structural.files[0].info).toBe(structural.files[3].info);
    expect(structural.files[0][symbol]).toBe(structural.files[1].info);
});

test("publishes every duplicate composite file and preserves shared metadata across skipped versions", () => {
    const meta = { size: 123 };
    const a = { sent: 0, meta },
        b = { sent: 0, meta };
    const files = [a, b, a, b, a];
    const state = createState({
        files,
        mirror: files,
        other: [b, a, b, a, a],
        selected: a,
    });
    const write = state.at("files", 0, "sent");
    const initial = state.get();
    for (let i = 1; i <= 5; i++) {
        write.set(i);
        state.get();
    }
    const held = state.get();
    write.set(6);
    const changed = state.get();
    expect(changed.files).toBe(changed.mirror);
    expect(changed.files.map((f) => f.sent)).toEqual([6, 0, 6, 0, 6]);
    expect(changed.other.map((f) => f.sent)).toEqual([0, 6, 0, 6, 6]);
    expect(changed.selected).toBe(changed.other[1]);
    expect(changed.files[1]).toBe(held.files[1]);
    expect(held.files.map((f) => f.sent)).toEqual([5, 0, 5, 0, 5]);
    expect(initial.selected.sent).toBe(0);
    const imported = createState(changed);
    expect(imported.get().files).toBe(imported.get().mirror);
    imported.at("other", 1, "sent").set(91);
    expect(imported.get().selected.sent).toBe(91);
    expect(changed.selected.sent).toBe(6);
    state.at("files", 1, "meta", "size").set(231);
    write.set(7);
    for (const f of state.get().files) expect(f.meta.size).toBe(231);
    expect(held.selected.meta.size).toBe(123);
    state.update((d) => {
        d.files.reverse();
        d.files.push(d.files[1]);
    });
    const reversed = state.get();
    expect(reversed.files.map((f) => f.sent)).toEqual([7, 0, 7, 0, 7, 0]);
});

test("historical bare file arrays stay frozen and preserve their prototype through adjacent edits", () => {
    const files = Array.from({ length: 6 }, (_, i) => ({
        sent: 0,
        meta: { i },
    }));
    Object.setPrototypeOf(files, null);
    const store = createState({ files });
    const old = store.get().files;
    const field = store.at("files", 2, "sent");
    let previous = old;
    for (let i = 1; i <= 8; i++) {
        field.set(i);
        const next = store.get().files;
        expect(Object.getPrototypeOf(next)).toBeNull();
        expect(Object.isFrozen(next)).toBe(true);
        expect(next[2].sent).toBe(i);
        expect(previous[2].sent).toBe(i - 1);
        expect(Reflect.set(next, 2, next[0])).toBe(false);
        previous = next;
    }
    expect(old[2].sent).toBe(0);
});

test("projects native collection cycles, shared values, and insertion order across updates", () => {
    const row = { n: 1 };
    const map = new Map<unknown, unknown>();
    const set = new Set<unknown>();
    map.set("row", row);
    map.set(set, map);
    map.set(map, set);
    set.add(map);
    set.add(row);
    set.add(set);
    const store = createState({ map, set, row });
    const old = store.get();
    expect(old.map.get(old.set)).toBe(old.map);
    expect(old.map.get(old.map)).toBe(old.set);
    expect([...old.set]).toEqual([old.map, old.row, old.set]);
    store.update((d) => {
        d.map.delete("row");
        d.row.n = 2;
        d.map.set("row", d.row);
        d.set.delete(d.row);
        d.set.add(d.row);
    });
    const next = store.get();
    expect([...next.map.keys()]).toEqual([next.set, next.map, "row"]);
    expect(next.map.get(next.set)).toBe(next.map);
    expect(next.map.get("row")).toBe(next.row);
    expect([...next.set]).toEqual([next.map, next.set, next.row]);
    expect(old.row.n).toBe(1);
    expect(next.row.n).toBe(2);
});

test("rotation keeps unchanged file versions and expires proofs for combined edits", () => {
    const meta = { size: 12 };
    const a = { sent: 0, meta, label: "a" as string | undefined };
    const b = { sent: 0, meta, label: "b" as string | undefined };
    const store = createState({ files: [a, b, a, b], selected: a });
    const first = store.get();
    for (let i = 1; i <= 3; i++) {
        store.at("files", 0, "sent").set(i);
        store.get();
    }
    const before = store.get();
    const live = store.live().selected;
    const published: number[] = [];
    store.subscribe((s) => published.push(s.files[0].sent));
    store.update((d) => d.files.push(d.files.shift()!));
    const rotated = store.get();
    expect(rotated.files[0]).toBe(before.files[1]);
    expect(rotated.files[1]).toBe(before.selected);
    expect(rotated.files[3]).toBe(rotated.selected);
    expect(() =>
        store.update((d) => {
            d.files.reverse();
            d.selected.meta.size = 0;
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(store.get()).toBe(rotated);
    store.update((d) => {
        d.files.reverse();
        Reflect.deleteProperty(d.selected, "label");
        d.selected.meta.size = 44;
        d.files[1] = { sent: 8, label: "new", meta: d.selected.meta };
    });
    const next = store.get();
    expect(published).toEqual([0, 3]);
    expect(next.files[0]).toBe(next.selected);
    expect(Object.hasOwn(next.selected, "label")).toBe(false);
    expect(next.files.every((f) => f.meta === next.selected.meta)).toBe(true);
    expect(live.meta.size).toBe(44);
    expect(next.files[1].sent).toBe(8);
    expect(before.selected.label).toBe("a");
    expect(rotated.selected.meta.size).toBe(12);
    expect(first.selected.sent).toBe(0);
});

test("repeated dense publications preserve native frozen array descriptors and cloning", () => {
    const store = createState(
        Array.from({ length: 4608 }, (_, id) => ({ id })),
    );
    const held = store.get();
    for (let n = 1; n <= 9; n++) {
        store.at(15, "id").set(-n);
        const rows = store.get();
        expect(Object.getPrototypeOf(rows)).toBe(Array.prototype);
        expect(Object.isFrozen(rows)).toBe(true);
        expect(Object.keys(rows)).toHaveLength(4608);
        expect(Object.getOwnPropertyDescriptor(rows, "15")).toEqual({
            value: rows[15],
            writable: false,
            configurable: false,
            enumerable: true,
        });
        expect(Object.getOwnPropertyDescriptor(rows, "length")?.writable).toBe(
            false,
        );
        expect(Reflect.set(rows, 4608, rows[0])).toBe(false);
        expect(rows[15].id).toBe(-n);
    }
    expect(structuredClone(store.get())[15].id).toBe(-9);
    expect(held[15].id).toBe(15);
});

test("address batches publish exactly the owners with a lasting change", () => {
    const store = createState({ a: { x: 0, y: 1 }, b: { x: NaN } });
    const first = store.at("a", "x"),
        neighbor = store.at("a", "y"),
        other = store.at("b", "x");
    const old = store.get();
    const seen: number[] = [];
    store.subscribe((s) => seen.push(s.a.y));
    expect(
        store.updateFields((write) => {
            write(first, -0);
            write(other, 2);
            write(first, 0);
            write(other, NaN);
        }),
    ).toBe(false);
    expect(store.get()).toBe(old);
    expect(
        store.updateFields((write) => {
            write(first, 7);
            write(neighbor, 4);
            write(other, 9);
            write(first, 0);
        }),
    ).toBe(true);
    expect(seen).toEqual([4]);
    expect(store.get().a.x).toBe(0);
    expect(store.get().b.x).toBe(9);
    expect(old.b.x).toBeNaN();
});

test("array path snapshots retain aliases across skipped versions and invalidate on structure changes", () => {
    const row = { qty: 1, price: 3 };
    const store = createState({
        rows: [row, { qty: 2, price: 9 }, row],
        alias: row,
        flags: [0, 1],
    });
    const live = store.live().rows;
    const before = store.get("rows")!;
    expect(Object.isFrozen(before)).toBe(true);
    const qty = store.at("alias", "qty");
    const price = store.at("rows", 2, "price");
    qty.set(5);
    store.updateFields((write) => {
        write(qty, 6);
        write(price, 4);
    });
    store.update((d) => {
        d.rows[0].qty++;
    });
    const next = store.get("rows")!;
    expect(next.map((r) => r.qty)).toEqual([7, 2, 7]);
    expect(next[0]).toBe(next[2]);
    expect(next[0].price).toBe(4);
    expect(next[1]).toBe(before[1]);
    expect(before[0]).toEqual({ qty: 1, price: 3 });
    expect(() =>
        store.update((d) => {
            d.rows.reverse();
            d.rows[0].qty++;
            throw Error("stop");
        }),
    ).toThrow("stop");
    expect(store.get("rows")).toBe(next);
    store.update((d) => {
        d.rows.shift();
    });
    qty.set(8);
    expect(store.get("rows")!.map((r) => r.qty)).toEqual([2, 8]);
    expect(store.get().rows[1]).toBe(store.get().alias);
    expect(live[1].qty).toBe(8);
    expect(next[0].qty).toBe(7);
    const flags = store.get("flags")!;
    store.at("flags", 1).set(7);
    expect(store.get("flags")).toEqual([0, 7]);
    expect(flags).toEqual([0, 1]);
});

test("a branch observer receives current protected rows across edits and replacement", () => {
    const store = createState({ rows: [{ n: 1 }], other: [{ n: 0 }] });
    const seen: number[] = [];
    const saved = store.get("rows")!;
    const replacements: number[] = [];
    store.at("rows").subscribe((rows) => {
        expect(Object.isFrozen(rows)).toBe(true);
        replacements.push(rows![0].n);
    });
    store.at("rows", 0, "n").subscribe(() => {
        const rows = store.get("rows")!;
        expect(Object.isFrozen(rows)).toBe(true);
        seen.push(rows[0].n);
    });
    store.at("rows", 0, "n").set(2);
    store.get("other");
    store.update((d) => {
        d.rows[0].n = 3;
    });
    store.set({ rows: [{ n: 4 }], other: [] });
    expect(seen).toEqual([2, 3, 4]);
    expect(replacements).toEqual([4]);
    expect(saved[0].n).toBe(1);
});

test("consecutive branch reads patch every alias and reimport frozen versions independently", () => {
    const row = { n: 0 };
    const store = createState({
        rows: [row, { n: -1 }, row],
        alias: row,
        other: 0,
    });
    const old = store.get("rows")!;
    store.at("alias", "n").set(1);
    const one = store.get("rows")!;
    store.update((d) => {
        d.rows[2].n++;
    });
    const two = store.get("rows")!;
    store.at("other").set(3);
    const same = store.get("rows")!;
    const imported = createState({ rows: two });
    imported.at("rows", 0, "n").set(3);
    expect(imported.get("rows", 2, "n")).toBe(3);
    for (const [i, version] of [old, one, two, same].entries()) {
        expect(Object.isFrozen(version)).toBe(true);
        expect(Object.isFrozen(version[0])).toBe(true);
        expect(version[0].n).toBe(Math.min(i, 2));
        expect(version[0]).toBe(version[2]);
        expect(version[1]).toBe(old[1]);
    }
    expect(store.get("alias", "n")).toBe(2);
});

test("nested branch rows never reuse an outdated child and null-prototype arrays remain protected", () => {
    const rows = [{ n: 0 }];
    Object.setPrototypeOf(rows, null);
    const store = createState({ rows, nested: [{ child: { n: 0 } }] });
    for (const key of ["rows", "nested"] as const) {
        for (let n = 1; n <= 5; n++) {
            if (key === "rows")
                store.update((d) => {
                    d.rows[0].n = n;
                });
            if (key === "nested") store.at("nested", 0, "child", "n").set(n);
            const version = store.get(key)!;
            expect(Object.isFrozen(version)).toBe(true);
            if (key === "rows")
                expect(Object.getPrototypeOf(version)).toBeNull();
            const value = version[0];
            expect("child" in value ? value.child.n : value.n).toBe(n);
        }
    }
});

test("sparse branch reads reconcile every changed scalar slot, alias and replacement", () => {
    const row = { n: 0 };
    const state = createState({
        rows: [row, { n: 1 }, row],
        flags: [NaN, -0, 4],
    });
    const first = state.get("rows")!;
    state.at("rows", 0, "n").set(3);
    state.at("rows", 1, "n").set(4);
    const second = state.get("rows")!;
    state.at("rows", 1, "n").set(5);
    state.at("rows", 2, "n").set(6);
    state.at("rows", 1, "n").set(7);
    const third = state.get("rows")!;
    expect(third.map((v) => v.n)).toEqual([6, 7, 6]);
    expect(third[2]).toBe(third[0]);
    expect(first.map((v) => v.n)).toEqual([0, 1, 0]);
    expect(second.map((v) => v.n)).toEqual([3, 4, 3]);
    expect(Object.isFrozen(third[1])).toBe(true);
    state.update((d) => {
        d.rows.reverse();
        d.rows.push({ n: 12 });
    });
    expect(state.get("rows")!.map((v) => v.n)).toEqual([6, 7, 6, 12]);
    state.get("flags");
    state.at("flags", 2).set(0);
    const old = state.get("flags")!;
    state.at("flags", 0).set(8);
    state.at("flags", 1).set(0);
    const now = state.get("flags")!;
    expect(now).toEqual([8, 0, 0]);
    expect(old).toEqual([NaN, -0, 0]);
});

test("scalar collection history preserves membership, order and aliases through many generations", () => {
    const map = new Map<number, number | undefined>(
        Array.from({ length: 128 }, (_, i) => [i, i]),
    );
    const set = new Set(map.keys());
    const store = createState({ map, alias: map, set, tick: 0 });
    const live = store.live();
    const checks: (() => void)[] = [];
    for (let i = 0; i < 110; i++) {
        const key = [NaN, 0, -0, 23, 78, 135, 17][i % 7];
        const v = i % 5 === 0 ? undefined : i;
        const remove = i % 3 === 0;
        const old = store.get();
        const savedMap = new Map(map);
        const savedSet = new Set(set);
        if (i % 6 === 0)
            checks.push(() => {
                expect([...old.map]).toEqual([...savedMap]);
                expect([...old.set]).toEqual([...savedSet]);
                const rebuilt = createState(old);
                expect([...rebuilt.live().map]).toEqual([...savedMap]);
                expect([...rebuilt.live().set]).toEqual([...savedSet]);
                expect(rebuilt.live().map).toBe(rebuilt.live().alias);
            });
        store.update((d) => {
            d.tick++;
            if (remove) d.map.delete(key);
            else d.map.set(key, v);
            if (!d.set.delete(key)) d.set.add(key);
        });
        if (remove) map.delete(key);
        else map.set(key, v);
        if (!set.delete(key)) set.add(key);
        const snap = store.get();
        expect(snap.map).toBe(snap.alias);
        expect(snap.map.size).toBe(map.size);
        expect(snap.set.size).toBe(set.size);
        for (const k of [NaN, -0, 23, 78, 135, 17, 44]) {
            expect(snap.map.has(k)).toBe(map.has(k));
            expect(snap.map.get(k)).toBe(map.get(k));
            expect(snap.set.has(k)).toBe(set.has(k));
        }
    }
    const kept = store.get();
    expect(() =>
        store.update((d) => {
            d.map.set(1, 99);
            d.set.clear();
            throw Error("abort");
        }),
    ).toThrow("abort");
    expect(store.get()).toBe(kept);
    expect(() => Map.prototype.set.call(kept.map, 1, 3)).toThrow();
    expect(() => Set.prototype.add.call(kept.set, 1)).toThrow();
    store.update((d) => {
        d.map.clear();
        d.set.clear();
    });
    expect(live.map.size).toBe(0);
    expect([...kept.map]).toEqual([...map]);
    expect([...kept.set]).toEqual([...set]);
    checks.forEach((check) => check());
});

test("a detached collection branch survives later edits, draft iteration and an object-valued replacement", () => {
    const store = createState({
        map: new Map<number, number | { n: number }>(
            Array.from({ length: 80 }, (_, i) => [i, i]),
        ),
    });
    const before = store.get("map")!;
    store.update((d) => {
        d.map.set(0, 9);
    });
    const middle = store.get("map")!;
    const get = middle.get;
    store.update((d) => {
        d.map.delete(0);
        d.map.set(0, { n: 3 });
        expect([...d.map.keys()].at(-1)).toBe(0);
    });
    const last = store.get("map")!;
    expect(before.get(0)).toBe(0);
    expect(get(0)).toBe(9);
    const entries: number[] = [];
    middle.forEach((_, k, owner) => {
        expect(owner).toBe(middle);
        entries.push(k);
    });
    expect(entries).toEqual([...before.keys()]);
    expect(last.get(0)).toEqual({ n: 3 });
    expect(Object.isFrozen(last.get(0))).toBe(true);
    expect([...last.keys()].at(-1)).toBe(0);
});

test("historical lookups and iteration do not invoke application collection brand checks", () => {
    const state = createState({
        map: new Map(Array.from({ length: 80 }, (_, i) => [i, i] as const)),
        set: new Set(Array.from({ length: 80 }, (_, i) => i)),
    });
    state.get();
    state.update((d) => {
        d.map.set(0, 10);
        d.set.delete(1);
    });
    const current = state.get();
    let checks = 0;
    const previous = Object.getOwnPropertyDescriptor(Map, Symbol.hasInstance);
    let observed: unknown[];
    try {
        Object.defineProperty(Map, Symbol.hasInstance, {
            configurable: true,
            value(value: unknown) {
                checks++;
                return Function.prototype[Symbol.hasInstance].call(Map, value);
            },
        });
        observed = [
            current.map.get(4),
            current.set.has(2),
            [...current.map].length,
            [...current.set].length,
        ];
    } finally {
        if (previous) Object.defineProperty(Map, Symbol.hasInstance, previous);
        else Reflect.deleteProperty(Map, Symbol.hasInstance);
    }
    expect(checks).toBe(0);
    expect(observed).toEqual([4, true, 80, 79]);
});

test("array snapshots keep private receivers out of replaced native call properties", () => {
    const row = { value: 1 };
    const state = createState({ rows: [row, { value: 2 }, row] });
    const values = createState([1, 2, 3]);
    const first = state.get("rows")!;
    const edit = state.at("rows", 0, "value");
    edit.set(3);
    const previous = state.get("rows")!;
    edit.set(4);
    const composite = createState({
        rows: [
            { value: 0, meta: { size: 1 } },
            { value: 1, meta: { size: 2 } },
        ],
    });
    const field = composite.at("rows", 0, "value");
    composite.get();
    field.set(1);
    const savedRoot = composite.get();
    field.set(2);
    const methods = [Array.prototype.indexOf, Array.prototype.toSpliced].filter(
        Boolean,
    );
    let calls = 0;
    const saved = methods.map((method) =>
        Object.getOwnPropertyDescriptor(method, "call"),
    );
    try {
        for (const method of methods) {
            Object.defineProperty(method, "call", {
                configurable: true,
                value(receiver: unknown, ...args: unknown[]) {
                    calls++;
                    return Reflect.apply(method, receiver, args);
                },
            });
        }
        state.get("rows");
        values.get();
        composite.get();
    } finally {
        methods.forEach((method, i) => {
            const descriptor = saved[i];
            if (descriptor) Object.defineProperty(method, "call", descriptor);
            else Reflect.deleteProperty(method, "call");
        });
    }
    expect(calls).toBe(0);
    const current = state.get("rows")!;
    expect(current[0]).toBe(current[2]);
    expect(current[0].value).toBe(4);
    expect(current[1]).toBe(first[1]);
    expect(previous[0].value).toBe(3);
    expect(first[0].value).toBe(1);
    expect(Object.isFrozen(current)).toBe(true);
    expect(values.get()).toEqual([1, 2, 3]);
    expect(savedRoot.rows[0].value).toBe(1);
    expect(composite.get().rows[0].value).toBe(2);
    expect(composite.get().rows[1]).toBe(savedRoot.rows[1]);
});
