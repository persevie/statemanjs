/** @jest-environment node */
import { createComputedState, createState } from "../index";

describe("createState with private ownership", () => {
    test("reads live and historical collections using the original lookup methods", () => {
        const store = createState({
            entries: new Map([["kept", 1]]),
            members: new Set(["kept"]),
        });
        const snapshot = store.get();
        const live = store.live();
        const get = live.entries.get;
        const has = live.entries.has;
        const includes = live.members.has;
        store.update((draft) => {
            draft.entries.set("kept", 2);
            draft.entries.set("added", 3);
            draft.members.delete("kept");
        });

        const methods = [
            [Map.prototype, "get"],
            [Map.prototype, "has"],
            [Set.prototype, "has"],
        ] as const;
        const originals = methods.map(([prototype, key]) =>
            Object.getOwnPropertyDescriptor(prototype, key)!,
        );
        let calls = 0;
        let observed: unknown[] = [];
        try {
            methods.forEach(([prototype, key], index) => {
                const original = originals[index];
                Object.defineProperty(prototype, key, {
                    ...original,
                    value(this: object, ...args: unknown[]) {
                        calls++;
                        return Reflect.apply(original.value, this, args);
                    },
                });
            });
            observed = [
                get("kept"),
                has("added"),
                includes("kept"),
                live.entries.get("added"),
                live.entries.has("added"),
                live.members.has("kept"),
                snapshot.entries.get("kept"),
                snapshot.entries.has("added"),
                snapshot.members.has("kept"),
            ];
        } finally {
            methods.forEach(([prototype, key], index) => {
                Object.defineProperty(prototype, key, originals[index]);
            });
        }

        expect(calls).toBe(0);
        expect(observed).toEqual([
            2,
            true,
            false,
            3,
            true,
            false,
            1,
            false,
            true,
        ]);
    });

    test("rejects removed options and leaves batching available", () => {
        for (const options of [
            { arrayOrder: "copy" },
            { transactionsLen: 0 },
            { defaultComparator: "ref" },
            { ownership: "copy" },
        ]) {
            expect(() =>
                Reflect.apply(createState, undefined, [{ qty: 1 }, options]),
            ).toThrow(/only the batch option/);
        }
    });

    test("copies input and inserted data and preserves owned aliases", () => {
        const external = { qty: 1 };
        const store = createState({
            rows: [external, external],
            map: new Map<string, typeof external>(),
            selected: new Set<typeof external>(),
        });
        const root = store.live();
        const row = root.rows[0];
        external.qty = 9;
        expect(row.qty).toBe(1);
        expect(root.rows[1]).toBe(row);
        expect(Object.getOwnPropertyDescriptor(root.rows, "0")?.value).toBe(
            row,
        );
        expect(() => {
            // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
            row.qty = 2;
        }).toThrow(/read-only/);
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        expect(() => root.map.set("forbidden", external)).toThrow(/read-only/);
        expect(() => Object.defineProperty(row, "qty", { value: 2 })).toThrow();
        expect(Reflect.setPrototypeOf(row, null)).toBe(false);

        const inserted = { qty: 4 };
        store.update((draft) => {
            draft.rows.push(inserted);
            draft.map.set("new", draft.rows[2]);
            draft.selected.add(draft.rows[2]);
            expect(() => {
                // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
                row.qty = 90;
            }).toThrow(/read-only/);
            expect(root.rows.length).toBe(2);
        });
        inserted.qty = 7;
        expect(root.rows[2].qty).toBe(4);
        expect(root.map.get("new")).toBe(root.rows[2]);
        expect([...root.selected][0]).toBe(root.rows[2]);
        const unwrapped = store.copy();
        expect(unwrapped.map.get("new")).toBe(unwrapped.rows[2]);
        unwrapped.rows[2].qty = 66;
        expect(root.rows[2].qty).toBe(4);
    });

    test("keeps live identity after reordering and publishes only committed changes", () => {
        const store = createState({
            rows: [{ qty: 1 }, { qty: 2 }, { qty: 3 }],
        });
        const retained = store.live().rows[0];
        let draftRow: typeof retained | undefined;
        const published: number[] = [];
        store.subscribe((state) => {
            expect(() => {
                // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
                draftRow!.qty = 9;
            }).toThrow();
            // A subscriber write commits at once; the empty update changes nothing.
            expect(store.update(() => {})).toBe(false);
            published.push(state.rows[2].qty);
        });
        expect(
            store.update((draft) => {
                draftRow = draft.rows.shift()!;
                // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
                draftRow.qty = 4;
                draft.rows.push(draftRow);
                expect(retained.qty).toBe(1);
                expect(store.live().rows[0]).toBe(retained);
            }),
        ).toBe(true);
        expect(store.live().rows[2]).toBe(retained);
        expect(retained.qty).toBe(4);
        expect(published).toEqual([4]);
        expect(store.getRevision!()).toBe(1);
        expect(
            store.update((draft) => {
                draft.rows[2].qty = 5;
                draft.rows[2].qty = 4;
            }),
        ).toBe(false);
        expect(published).toEqual([4]);
        expect(store.getRevision!()).toBe(1);
    });

    test("compares the final dictionary shape after deletion, restoration and abort", () => {
        const tag = Symbol("tag");
        const store = createState({
            records: { first: 1, last: 2, [tag]: 3 } as Record<
                PropertyKey,
                number
            >,
            other: { first: 9 },
        });
        const before = store.get();
        const live = store.live().records;
        const delivered: PropertyKey[][] = [];
        store.subscribe(() => delivered.push(Reflect.ownKeys(live)));
        expect(
            store.update(({ records }) => {
                delete records[tag];
                records[tag] = 3;
                records.temporary = 42;
                delete records.temporary;
            }),
        ).toBe(false);
        expect(() =>
            store.update(({ records }) => {
                delete records.first;
                throw Error("abort");
            }),
        ).toThrow("abort");
        expect(delivered).toEqual([]);
        expect(
            store.update(({ records, other }) => {
                delete records.first;
                records.first = 1;
                Reflect.deleteProperty(other, "first");
            }),
        ).toBe(true);
        expect(delivered).toEqual([["last", "first", tag]]);
        expect(store.live().other.first).toBeUndefined();
        expect(Reflect.ownKeys(before.records)).toEqual(["first", "last", tag]);
        expect(before.other.first).toBe(9);
    });

    test("isolates a structural edit through aliases, late subscriptions and in-callback snapshots", () => {
        const initial: Record<PropertyKey, { count: number }> = {
            old: { count: 1 },
        };
        const store = createState({ left: initial, right: initial });
        const live = store.live().right;
        const oldRow = live.old;
        const slot = store.at("right", "old", "count");
        const seen = vi.fn();
        const filter = vi.fn();
        let prior = store.get();
        store.update(({ left }) => {
            delete left.old;
            left["__proto__"] = { count: 2 };
            prior = store.get();
            expect(live.old).toBe(oldRow);
            slot.subscribe(seen);
            store.subscribe(filter, { properties: ["right.old"] });
        });
        expect(seen).toHaveBeenCalledTimes(1);
        expect(seen).toHaveBeenCalledWith(undefined);
        expect(filter).toHaveBeenCalledTimes(1);
        expect(live).toBe(store.live().left);
        expect(Object.keys(live)).toEqual(["__proto__"]);
        expect(live["__proto__"].count).toBe(2);
        expect(prior.right.old.count).toBe(1);
        expect(store.get("right", "old", "count")).toBeUndefined();
    });

    test("rebinds addresses after structural commits and keeps unaffected listeners silent", () => {
        const rows: Record<string, { count: number }> = {
            x: { count: 1 },
            y: { count: 2 },
        };
        const state = createState({ rows, alias: rows });
        const x = state.at("alias", "x", "count");
        const added = state.at("rows", "z", "count");
        const untouched = vi.fn();
        const events: unknown[] = [];
        state.at("rows", "y", "count").subscribe(untouched);
        x.subscribe((v) =>
            events.push(["x", v, state.get("rows", "z", "count")]),
        );
        state.update((d) => {
            const row = d.rows.x;
            delete d.rows.x;
            d.rows.z = row;
            added.subscribe((v) =>
                events.push(["z", v, state.get("alias", "x", "count")]),
            );
        });
        added.set(5);
        expect(events).toEqual([
            ["x", undefined, 1],
            ["z", 1, undefined],
            ["z", 5, undefined],
        ]);
        expect(untouched).not.toHaveBeenCalled();
    });

    test("materializes a dictionary on reflection and drops every pending edit on abort", () => {
        const state = createState({ a: { n: 1 }, b: { n: 2 } } as Record<
            PropertyKey,
            { n: number }
        >);
        const tag = Symbol();
        const prior = state.get();
        const live = state.live();
        const notify = vi.fn();
        state.subscribe(notify);
        expect(() =>
            state.update((draft) => {
                const row = draft.a;
                delete draft.a;
                draft[tag] = row;
                expect(Reflect.ownKeys(draft)).toEqual(["b", tag]);
                expect(Object.getOwnPropertyDescriptor(draft, tag)?.value).toBe(
                    row,
                );
                draft[tag].n++;
                expect(live.a.n).toBe(1);
                throw Error("reject");
            }),
        ).toThrow("reject");
        expect(Reflect.ownKeys(live)).toEqual(["a", "b"]);
        expect(state.get()).toBe(prior);
        expect(notify).not.toHaveBeenCalled();
        state.update((draft) => {
            const row = draft.a;
            delete draft.a;
            draft[tag] = row;
            draft["2"] = { n: 3 };
            draft.z = { n: 4 };
        });
        expect(Reflect.ownKeys(live)).toEqual(["2", "b", "z", tag]);
        expect(state.get()[tag].n).toBe(1);
        expect(prior.a.n).toBe(1);
        expect(notify).toHaveBeenCalledTimes(1);
    });

    test("discards ordinary and native writes when the callback throws", () => {
        const sparse = ["a", "b", "c"];
        Reflect.deleteProperty(sparse, "1");
        const store = createState({
            rows: sparse,
            map: new Map([["a", 1]]),
            date: new Date(100),
            selected: new Set(["a"]),
        });
        const published = vi.fn();
        store.subscribe(published);
        const original = new Error("abort");
        let thrown: unknown;
        try {
            store.update((draft) => {
                draft.rows[1] = "b";
                draft.rows.length = 1;
                draft.map.set("b", 2).delete("a");
                draft.date.setTime(200);
                draft.selected.add("b").delete("a");
                throw original;
            });
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBe(original);
        expect(1 in store.live().rows).toBe(false);
        expect(store.live().rows.length).toBe(3);
        expect([...store.live().map]).toEqual([["a", 1]]);
        expect([...store.live().selected]).toEqual(["a"]);
        expect(store.live().date.getTime()).toBe(100);
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        expect(() => store.live().date.setTime(300)).toThrow(/read-only/);
        expect(published).not.toHaveBeenCalled();
        expect(store.getRevision!()).toBe(0);
    });

    test("revokes returned methods, iterators and async continuations", async () => {
        const store = createState(new Map<string, number>());
        let append!: (key: string, value: number) => unknown;
        let iterator!: Iterator<[string, number]>;
        let continuation: unknown;
        expect(() =>
            // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
            store.update(async (draft) => {
                append = draft.set;
                iterator = draft.entries();
                append("first", 1);
                await Promise.resolve();
                try {
                    draft.set("late", 2);
                } catch (error) {
                    continuation = error;
                    throw error;
                }
            }),
        ).toThrow(/synchronously/);
        expect(() => append("second", 2)).toThrow(/expired/);
        expect(() => iterator.next()).toThrow(/expired/);
        expect(store.live().size).toBe(0);
        await Promise.resolve();
        expect(continuation).toBeInstanceOf(TypeError);
    });

    test("acquires an inherited row moved into an own slot by shift", () => {
        const index = 257;
        const key = String(index);
        const external = { qty: 42 };
        const store = createState({
            rows: Array.from({ length: 300 }, (_, qty) => ({ qty })),
        });
        const before = store.get();
        const length = Array.prototype.length;
        const original = Object.getOwnPropertyDescriptor(Array.prototype, key);
        let writeAfterUpdate: (() => boolean) | undefined;
        Object.defineProperty(Array.prototype, key, {
            configurable: true,
            get() {
                writeAfterUpdate = () =>
                    Reflect.set(this, index - 1, { qty: -2 });
                return external;
            },
            set() {
                throw new Error("inherited setter received a write");
            },
        });
        try {
            store.update((draft) => {
                const shift = draft.rows.shift;
                delete draft.rows[index];
                shift.call(draft.rows);
            });
        } finally {
            if (original) Object.defineProperty(Array.prototype, key, original);
            else Reflect.deleteProperty(Array.prototype, key);
            Array.prototype.length = length;
        }

        expect(writeAfterUpdate).toBeDefined();
        expect(writeAfterUpdate).toThrow(TypeError);
        expect(store.live().rows[index - 1]).not.toBe(external);
        const after = store.get();
        expect(Object.isFrozen(after.rows[index - 1])).toBe(true);
        external.qty = -1;
        expect(after.rows[index - 1].qty).toBe(42);
        expect(store.live().rows[index - 1].qty).toBe(42);
        expect(before.rows[index].qty).toBe(index);
    });

    test("native draft shift preserves holes, property flags and row identity", () => {
        const rows: { qty: number }[] = [];
        rows.length = 4;
        const first = { qty: 3 };
        rows[0] = first;
        Object.defineProperty(rows, "2", { value: first, enumerable: false });
        const store = createState(rows);
        const live = store.live();
        const retained = live[0];
        store.update((draft) => {
            const removed = draft.shift();
            expect(0 in draft).toBe(false);
            expect(2 in draft).toBe(false);
            expect(draft[1]).toBe(removed);
            draft.push(removed!);
        });
        expect(live.length).toBe(4);
        expect(Object.keys(live)).toEqual(["1", "3"]);
        expect(live[1]).toBe(retained);
        expect(live[3]).toBe(retained);

        const nonEnumerable = Object.defineProperty([{ qty: 0 }], "0", {
            enumerable: false,
        });
        nonEnumerable.push({ qty: 4 });
        const sparse = createState(nonEnumerable);
        sparse.update((draft) => {
            draft.shift();
        });
        expect(Object.keys(sparse.live())).toEqual([]);
        expect(sparse.live()[0].qty).toBe(4);
    });

    test("copies sparse own fields without invoking inherited setters", () => {
        const key = "privateDraftField";
        const row = { qty: 3 };
        const rows = new Array<{ qty: number }>(6);
        rows[0] = row;
        Object.defineProperty(rows, "4", { value: row, enumerable: false });
        Object.defineProperty(rows, key, { value: row, enumerable: true });
        const store = createState({ rows });
        const previous = store.get();
        const live = store.live().rows[0];
        const property = Object.getOwnPropertyDescriptor(Array.prototype, key);
        let inheritedCalls = 0;
        let changed: boolean;
        try {
            Object.defineProperty(Array.prototype, key, {
                configurable: true,
                set() {
                    inheritedCalls++;
                },
            });
            changed = store.update((draft) => {
                draft.rows[1] = draft.rows[4];
                draft.rows[1].qty++;
            });
        } finally {
            if (property) Object.defineProperty(Array.prototype, key, property);
            else Reflect.deleteProperty(Array.prototype, key);
        }

        expect(inheritedCalls).toBe(0);
        expect(changed).toBe(true);
        expect(store.live().rows[1]).toBe(live);
        const next = store.get();
        expect(Object.hasOwn(previous.rows, "1")).toBe(false);
        expect(Object.hasOwn(next.rows, "2")).toBe(false);
        expect(next.rows[1].qty).toBe(4);
        expect(previous.rows[0].qty).toBe(3);
        expect(
            Object.getOwnPropertyDescriptor(next.rows, "4")?.enumerable,
        ).toBe(false);
        expect(Object.getOwnPropertyDescriptor(next.rows, key)?.value).toBe(
            next.rows[1],
        );
    });

    test("copies a dense draft without reading a substituted array iterator", () => {
        const store = createState({ rows: [11, 22, 33] });
        const live = store.live().rows;
        const before = store.get();
        const published: number[] = [];
        store.subscribe((value) => published.push(value.rows[0]));
        const original = Object.getOwnPropertyDescriptor(
            Array.prototype,
            Symbol.iterator,
        )!;
        Object.defineProperty(Array.prototype, Symbol.iterator, {
            configurable: true,
            get() {
                if (Array.isArray(this) && this[0] === 11)
                    throw Error("private backing iterator");
                return original.value;
            },
        });
        try {
            store.update((draft) => {
                draft.rows[0] = 44;
            });
        } finally {
            Object.defineProperty(Array.prototype, Symbol.iterator, original);
        }
        expect(store.live().rows).toBe(live);
        expect(live[0]).toBe(44);
        expect(published).toEqual([44]);
        expect(before.rows[0]).toBe(11);
    });

    test("copies dense draft slots without calling a substituted iterator next", () => {
        const store = createState({ rows: [11, 22, 33] });
        const iteratorPrototype = Object.getPrototypeOf([].values());
        const original = Object.getOwnPropertyDescriptor(
            iteratorPrototype,
            "next",
        )!;
        Object.defineProperty(iteratorPrototype, "next", {
            ...original,
            value() {
                const slot = original.value.call(this);
                if (slot.value === 11) throw Error("private backing slot");
                return slot;
            },
        });
        try {
            store.update((draft) => {
                draft.rows[0] = 44;
            });
        } finally {
            Object.defineProperty(iteratorPrototype, "next", original);
        }
        expect(store.getRevision!()).toBe(1);
        expect(store.get().rows).toEqual([44, 22, 33]);
    });

    test("observes aliases, cycles and exact subscription paths in one batch", async () => {
        type Row = { qty: number; label: string; self?: Row };
        const row: Row = { qty: 1, label: "A" };
        row.self = row;
        const store = createState({ left: row, right: row }, { batch: true });
        const total = createComputedState(
            () => store.live().left.qty * 2,
            [store],
        );
        const observed: string[] = [];
        store.subscribe((state) => observed.push("left:" + state.left.qty), {
            properties: ["left"],
        });
        store.subscribe((state) => observed.push("right:" + state.right.qty), {
            properties: ["right.self.qty"],
        });
        store.subscribe(() => observed.push("label"), {
            properties: ["left.label"],
        });
        const derived = vi.fn();
        total.subscribe(derived);
        store.update((draft) => {
            draft.left.qty++;
        });
        store.update((draft) => {
            draft.left.qty++;
        });
        expect(total.get()).toBe(6);
        expect(observed).toEqual([]);
        await Promise.resolve();
        expect(observed).toEqual(["left:3", "right:3"]);
        expect(derived).toHaveBeenLastCalledWith(6);
        const snapshot = store.copy();
        expect(snapshot.left.self).toBe(snapshot.right);
    });

    test("shares staged bytes among aliased views without leaking a backing buffer", () => {
        const buffer = new ArrayBuffer(3);
        const original = new Uint8Array(buffer);
        original.set([1, 2, 3]);
        const store = createState({
            buffer,
            bytes: original,
            data: new DataView(buffer),
        });
        const root = store.live();
        const tail = root.bytes.subarray(1);
        let argument: Uint8Array | undefined;
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        expect(() => root.bytes.fill(0)).toThrow(/read-only/);
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        expect(() => root.data.setUint8(0, 0)).toThrow(/read-only/);
        expect(root.bytes.buffer).toBe(root.buffer);
        expect(root.data.buffer).toBe(root.buffer);

        store.update((draft) => {
            draft.data.setUint8(1, 5);
            expect(draft.bytes[1]).toBe(5);
            draft.bytes.forEach((_value, index, bytes) => {
                argument = bytes;
                if (index === 1) bytes[2] = 9;
            });
            expect(argument).toBe(draft.bytes);
            expect(draft.data.getUint8(2)).toBe(9);
            expect([...tail]).toEqual([2, 3]);
        });
        expect(() => {
            argument![0] = 9;
        }).toThrow();
        expect([...tail]).toEqual([5, 9]);
        expect([...original]).toEqual([1, 2, 3]);
        const copy = root.bytes.map((value, _, receiver) => {
            expect(receiver).toBe(root.bytes);
            return value * 2;
        });
        copy.fill(0);
        expect([...root.bytes]).toEqual([1, 5, 9]);
        expect(() =>
            store.update((draft) => {
                draft.bytes.fill(7);
                throw new Error("abort bytes");
            }),
        ).toThrow("abort bytes");
        expect([...root.bytes]).toEqual([1, 5, 9]);
        const projected = store
            .createSelector((state) => [state.bytes, state.data] as const)
            .copy();
        expect(projected[0].buffer).toBe(projected[1].buffer);
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        projected[1].setUint8(0, 88);
        expect(projected[0][0]).toBe(88);
        expect(root.bytes[0]).toBe(1);
    });

    test("retains native iteration across a point publication and observes aliased writes at commit", () => {
        const input = new Uint16Array(new ArrayBuffer(6));
        input.set([1, 2, 3]);
        const store = createState({
            words: input,
            bytes: new Uint8Array(input.buffer),
        });
        const live = store.live().words;
        const iter = live.values();
        expect(iter.next().value).toBe(1);
        store.update((d) => {
            d.words[1] = 7;
        });
        expect([...iter]).toEqual([2, 3]);
        const sum = live.reduce((acc, value, i) => {
            if (i === 0)
                store.update((d) => {
                    d.words[2] = 11;
                });
            return acc + value;
        }, 0);
        expect(sum).toBe(11);
        const captured = store.get();
        const notices = vi.fn();
        store.at("words", 2).subscribe(notices);
        expect(
            store.update((d) => {
                d.words[2] = 14;
                const expected = Uint16Array.of(14);
                expect(d.bytes[4]).toBe(new Uint8Array(expected.buffer)[0]);
                expect(live[2]).toBe(11);
                expect(store.get()).toBe(captured);
            }),
        ).toBe(true);
        expect(notices).toHaveBeenCalledWith(14);
        expect(captured.words[2]).toBe(11);
        expect(live[2]).toBe(14);
        expect([...input]).toEqual([1, 2, 3]);
    });

    test("publishes actual encoded bytes, ignores rounded no-ops and revokes an aborted binary draft", () => {
        const values = new Uint8ClampedArray(new ArrayBuffer(1));
        const big = new BigInt64Array(new ArrayBuffer(8));
        values[0] = 255;
        big[0] = BigInt(1);
        const state = createState({ values, big });
        const seen = vi.fn();
        state.subscribe(seen);
        expect(
            state.update((d) => {
                d.values[0] = 1000;
            }),
        ).toBe(false);
        expect(
            state.update((d) => {
                d.big[0] = (BigInt(1) << BigInt(64)) + BigInt(1);
            }),
        ).toBe(false);
        let expired!: Uint8ClampedArray;
        expect(() =>
            state.update((d) => {
                expired = d.values;
                d.values[0] = 1.5;
                expect(state.live().values[0]).toBe(255);
                throw Error("abort");
            }),
        ).toThrow("abort");
        expect(() => expired[0]).toThrow();
        expect(seen).not.toHaveBeenCalled();
        const prior = state.get();
        state.update((d) => {
            d.values[0] = 1.5;
        });
        expect(state.live().values[0]).toBe(2);
        expect(prior.values[0]).toBe(255);
        expect(seen).toHaveBeenCalledTimes(1);
    });

    test("reads indices from the right buffer before commit, after commit and after rollback", () => {
        const stride = Float64Array.BYTES_PER_ELEMENT;
        const buffer = new ArrayBuffer(3 * stride);
        const original = new Float64Array(buffer);
        original.set([NaN, 2.5, -0]);
        const store = createState({
            values: original,
            alias: new Float64Array(buffer, stride),
        });
        const live = store.live().values;
        const tail = live.subarray(1);
        const previous = store.get().values;
        const observed: number[] = [];
        store.subscribe(() => observed.push(tail[0]));
        let readDraft: () => number = () => 0;

        expect(live[0]).toBeNaN();
        expect(live[2]).toBe(-0);
        expect(live.length).toBe(3);
        for (const key of ["-0", "01", "1e0", "3", "-1", "1.5"])
            expect(Reflect.get(live, key)).toBeUndefined();
        expect(Reflect.get(live, "1")).toBe(2.5);

        const getter = Symbol("view receiver");
        Object.defineProperty(Float64Array.prototype, getter, {
            configurable: true,
            get() {
                return this;
            },
        });
        try {
            expect(Reflect.get(live, getter)).toBe(live);
        } finally {
            Reflect.deleteProperty(Float64Array.prototype, getter);
        }

        store.update((draft) => {
            const values = draft.values;
            readDraft = () => values[1];
            draft.alias[0] = 4.75;
            expect(values[1]).toBe(4.75);
            expect(live[1]).toBe(2.5);
            expect(tail[0]).toBe(2.5);
        });
        expect(store.live().values).toBe(live);
        expect(live[1]).toBe(4.75);
        expect(tail[0]).toBe(4.75);
        expect(previous[1]).toBe(2.5);
        expect(readDraft).toThrow();
        expect(() => Reflect.set(live, "1", 7)).toThrow(/read-only/);
        expect(() => Reflect.set(tail, "0", 7)).toThrow(/read-only/);
        expect(() => Reflect.set(previous, "1", 7)).toThrow(/read-only/);

        expect(() =>
            store.update((draft) => {
                draft.values[1] = 9;
                expect(draft.alias[0]).toBe(9);
                expect(live[1]).toBe(4.75);
                throw Error("rollback");
            }),
        ).toThrow("rollback");
        expect(
            store.update((draft) => {
                draft.values[1] = 9;
                draft.alias[0] = 4.75;
            }),
        ).toBe(false);
        expect(live[1]).toBe(4.75);
        expect(tail[0]).toBe(4.75);
        expect(previous[1]).toBe(2.5);
        expect(original[1]).toBe(2.5);
        expect(observed).toEqual([4.75]);
    });

    test("acquires own descriptors without invoking inherited setters", () => {
        const key = Symbol("inherited setter");
        const setter = vi.fn();
        const shared = { qty: 1 };
        const input = { visible: shared, ["__proto__"]: shared, [key]: 2 };
        Object.defineProperty(input, "hidden", { value: 3 });
        Object.defineProperty(Object.prototype, key, {
            configurable: true,
            set: setter,
        });
        try {
            const store = createState(input);
            const current = store.live();
            const snapshot = store.get();
            expect(Object.getPrototypeOf(current)).toBe(Object.prototype);
            expect(Reflect.ownKeys(snapshot)).toEqual([
                "visible",
                "__proto__",
                "hidden",
                key,
            ]);
            expect(current.__proto__).toBe(current.visible);
            expect(snapshot.__proto__).toBe(snapshot.visible);
            expect(snapshot[key]).toBe(2);
            expect(
                Object.getOwnPropertyDescriptor(snapshot, "hidden"),
            ).toMatchObject({
                value: 3,
                enumerable: false,
            });
            expect(setter).not.toHaveBeenCalled();
        } finally {
            Reflect.deleteProperty(Object.prototype, key);
        }
    });

    test("captures a later own field after discovering an earlier nested value", () => {
        const source = { child: { qty: 1 }, later: 2 };
        source.child = new Proxy(source.child, {
            getPrototypeOf(child) {
                source.later = 3;
                return Reflect.getPrototypeOf(child);
            },
        });
        const input = new Proxy(source, {
            get() {
                throw new Error("Acquisition must read own descriptors");
            },
        });
        const store = createState(input);
        source.later = 4;
        const snapshot = store.get();
        expect(snapshot.child.qty).toBe(1);
        expect(snapshot.later).toBe(3);
    });

    test("rejects unsupported ingress and supports primitive replacement", () => {
        const store = createState({ value: { qty: 1 } });
        const other = createState({ value: store.live().value });
        expect(other.live().value).not.toBe(store.live().value);
        store.update((draft) => {
            expect(() => other.set(draft)).toThrow(/draft/);
            expect(() => {
                draft.value = {
                    get qty(): number {
                        throw new Error("getter ran");
                    },
                };
            }).toThrow(/data properties/);
            draft.value.qty = 2;
        });
        expect(other.live().value.qty).toBe(1);
        expect(store.live().value.qty).toBe(2);
        expect(() => createState(new SharedArrayBuffer(2))).toThrow();
        expect(() =>
            createState(new ArrayBuffer(2, { maxByteLength: 4 })),
        ).toThrow(/Resizable/);
        expect(() => createState({ regex: /hello/ })).toThrow(/Unsupported/);

        const text = createState("first");
        const publish = vi.fn();
        const stop = text.subscribe(publish);
        expect(text.set("first")).toBe(false);
        expect(text.set("next")).toBe(true);
        expect(publish).toHaveBeenCalledWith("next");
        expect(() => text.update(() => {})).toThrow(/set/);
        stop();
        expect(text.getActiveSubscribersCount()).toBe(0);
    });

    test("preserves scalar equality and committed state when root ingress fails", () => {
        const store = createState<unknown>(0);
        const publish = vi.fn();
        store.subscribe(publish);

        expect(store.set(-0)).toBe(true);
        expect(Object.is(store.get(), -0)).toBe(true);
        expect(store.set(NaN)).toBe(true);
        expect(store.set(NaN)).toBe(false);

        const callable = () => 1;
        expect(() => createState(callable)).toThrow(/callable/);
        expect(() => store.set(callable)).toThrow(/callable/);
        expect(() => store.set({ nested: callable })).toThrow(/callable/);
        expect(store.get()).toBeNaN();
        expect(store.getRevision?.()).toBe(2);
        expect(publish).toHaveBeenCalledTimes(2);
        expect(store.set(null)).toBe(true);
        expect(publish).toHaveBeenLastCalledWith(null);
    });
});

describe("committed typed array slices", () => {
    test("a saved method copies the current range while iterators keep their generation", () => {
        const input = new Float64Array(new ArrayBuffer(32));
        input.set([2, 4, 8, 16]);
        const store = createState({ values: input.subarray(1) });
        const view = store.live().values;
        const slice = view.slice;
        const iter = view.values();
        const first = slice(-2);
        store.update((d) => {
            d.values[1] = 9;
        });
        expect([...first]).toEqual([8, 16]);
        expect([...iter]).toEqual([4, 8, 16]);
        expect([...slice(0.9, Infinity)]).toEqual([4, 9, 16]);
        expect([...slice(NaN, -2)]).toEqual([4]);
        expect(slice(4).length).toBe(0);
        first.fill(0);
        expect(view[1]).toBe(9);
    });
    test("a nested read can retain its iterator when an outer slice throws", () => {
        const values = new Uint16Array(new ArrayBuffer(4));
        values.set([12, 14]);
        const store = createState({ values });
        const view = store.live().values;
        let held: ReturnType<typeof view.values> | undefined;
        const abort = Error("stop reading");
        const start = {
            valueOf() {
                expect([...view.slice(1)]).toEqual([14]);
                held = view.values();
                throw abort;
            },
        };
        expect(() => view.slice(start as unknown as number)).toThrow(abort);
        store.update((d) => {
            d.values[0] = 15;
        });
        expect([...held!]).toEqual([12, 14]);
        expect([...view.slice()]).toEqual([15, 14]);
    });
    test("a slice preserves its generation across argument coercion and custom species", () => {
        const values = new Float64Array(new ArrayBuffer(16));
        values.set([4, 8]);
        const store = createState({ values });
        const slice = store.live().values.slice;
        const start = {
            valueOf() {
                store.update((d) => {
                    d.values[0] = 5;
                });
                return 0;
            },
        };
        expect([...slice(Number.NaN, start as unknown as number)]).toEqual([]);
        expect([
            ...slice({
                valueOf() {
                    store.update((d) => {
                        d.values[0] = 6;
                    });
                    return 0;
                },
            } as unknown as number),
        ]).toEqual([5, 8]);
        const original = Object.getOwnPropertyDescriptor(
            Float64Array,
            Symbol.species,
        );
        let result;
        try {
            Object.defineProperty(Float64Array, Symbol.species, {
                configurable: true,
                get() {
                    store.update((d) => {
                        d.values[0] = 7;
                    });
                    return Float32Array;
                },
            });
            result = slice();
        } finally {
            if (original)
                Object.defineProperty(Float64Array, Symbol.species, original);
            else Reflect.deleteProperty(Float64Array, Symbol.species);
        }
        expect(result).toBeInstanceOf(Float32Array);
        expect([...result]).toEqual([6, 8]);
        expect(store.live().values[0]).toBe(7);
    });
});

describe("live indexed reads after repeated scans", () => {
    test("keeps a retained offset view coherent during publication, rollback and backing replacement", () => {
        const input = new ArrayBuffer(2048);
        const state = createState({
            bytes: new Uint8Array(input),
            values: new Float64Array(input, 16, 128),
        });
        const values = state.live().values;
        for (let pass = 0; pass < 2; pass++)
            for (let i = 0; i < values.length; i++) expect(values[i]).toBe(0);
        const observations: number[] = [];
        state.subscribe(() => observations.push(values[0]));
        const expected = new Float64Array(new ArrayBuffer(8));
        const bytes = new Uint8Array(expected.buffer);
        bytes[7] = 63;
        state.update((d) => {
            d.bytes[23] = 63;
        });
        expect(values[0]).toBe(expected[0]);
        expect(Reflect.defineProperty(values, "0", { value: 1 })).toBe(false);
        expect(() => Reflect.set(values, "0", 1)).toThrow();
        expect(Object.getPrototypeOf(values)).toBe(Float64Array.prototype);
        expect(Object.getOwnPropertyDescriptor(values, "0")?.value).toBe(
            expected[0],
        );
        const old = state.get();
        expect(() =>
            state.update((d) => {
                d.values[0] = 12;
                throw Error("cancel");
            }),
        ).toThrow("cancel");
        state.update((d) => {
            d.values[0] = 4.5;
            d.values[127] = -1;
        });
        expect(state.live().values).toBe(values);
        expect([values[0], values[127]]).toEqual([4.5, -1]);
        expect(old.values[0]).toBe(expected[0]);
        expect(observations).toEqual([expected[0], 4.5]);
    });

    test("pending byte edits keep native encodings across changes to another store", () => {
        const buffer = new ArrayBuffer(8);
        const data = new DataView(buffer);
        data.setUint32(0, 0x7ff800ab);
        data.setUint32(4, 0x12345678);
        const nan = data.getFloat64(0);
        const source = new ArrayBuffer(8);
        const native = new Float64Array(source);
        const storage = new ArrayBuffer(8);
        const outer = createState({
            value: new Float64Array(storage),
            bytes: new Uint8Array(storage),
        });
        const inner = createState(new BigUint64Array(new ArrayBuffer(8)));
        for (const value of [nan, -0, 12.25]) {
            native[0] = value;
            outer.update((d) => {
                d.value[0] = value;
                inner.update((draft) => {
                    draft[0] += BigInt("0x123456789ab");
                });
            });
            expect([...outer.live().bytes]).toEqual([
                ...new Uint8Array(source),
            ]);
        }
        expect(inner.live()[0]).toBe(BigInt(3) * BigInt("0x123456789ab"));
    });
});

test("the same live view follows repeated scans separated by a burst of writes", () => {
    const state = createState(new Float64Array(new ArrayBuffer(2048)));
    const view = state.live();
    function scan() {
        let sum = 0;
        for (let i = 0; i < view.length; i++) sum += view[i];
        return sum;
    }
    expect(scan() + scan()).toBe(0);
    for (let i = 1; i <= 80; i++)
        state.update((d) => {
            d[i] = i / 2;
        });
    expect(scan()).toBe(1620);
    expect(scan()).toBe(1620);
    state.update((d) => {
        d[0] = 4;
    });
    state.update((d) => {
        d[30] = -1;
    });
    expect(view[0]).toBe(4);
    expect(view[30]).toBe(-1);
    expect(scan()).toBe(1608);
    expect(state.live()).toBe(view);
});

test("mixed path-filtered deliveries retain versions through misses and whole-root replacement", () => {
    const store = createState({ status: 0, selected: 0, nested: { n: 1 } });
    const filtered = vi.fn();
    const all = vi.fn();
    store.subscribe(filtered, { properties: ["selected"] });
    const status = store.at("status");
    status.set(1);
    expect(filtered).not.toHaveBeenCalled();
    const stop = store.subscribe(all);
    status.set(2);
    expect(all).toHaveBeenCalledTimes(1);
    expect(all.mock.calls[0][0].status).toBe(2);
    expect(filtered).not.toHaveBeenCalled();
    store.at("selected").set(5);
    expect(all.mock.calls[1][0]).toBe(filtered.mock.calls[0][0]);
    stop();
    store.set({ status: 7, selected: 9, nested: { n: 2 } });
    expect(
        filtered.mock.calls.map(([s]) => [s.status, s.selected, s.nested.n]),
    ).toEqual([
        [2, 5, 1],
        [7, 9, 2],
    ]);
});

test("late dense edits use SameValue and distinguish holes from undefined during no-op detection", () => {
    const s = createState<(number | undefined)[]>([0, NaN, undefined, -0, 4]);
    const notify = vi.fn();
    s.subscribe(notify);
    const held = s.get();
    expect(
        s.update((d) => {
            d[3] = 0;
            d[3] = -0;
            d[1] = NaN;
        }),
    ).toBe(false);
    expect(s.get()).toBe(held);
    expect(
        s.update((d) => {
            d[3] = 0;
            d[4] = 5;
        }),
    ).toBe(true);
    expect(s.get()[3]).toBe(0);
    expect(held[3]).toBe(-0);
    expect(
        s.update((d) => {
            delete d[2];
        }),
    ).toBe(true);
    expect(Object.hasOwn(s.get(), 2)).toBe(false);
    expect(
        s.update((d) => {
            d[2] = undefined;
        }),
    ).toBe(true);
    expect(Object.hasOwn(s.get(), 2)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(3);
});

test("map entry import keeps primitive-key values private and shares object key/value aliases", () => {
    type Row = { n: number; self?: Row };
    const external: Row = { n: 1 };
    external.self = external;
    const state = createState(new Map<string | Row, Row>());
    state.update((d) => {
        d.set("current", external);
        d.set(external, external);
    });
    const snapshot = state.get();
    const [key] = Array.from(snapshot.keys()).filter(
        (k) => typeof k === "object",
    );
    expect(snapshot.get(key!)).toBe(key);
    const value = snapshot.get("current")!;
    expect(value.self).toBe(value);
    external.n = 4;
    expect(value.n).toBe(1);
    const notify = vi.fn();
    state.subscribe(notify);
    expect(() =>
        state.update((d) => {
            d.set("current", { n: 9 });
            Reflect.apply(d.set, d, ["invalid", () => 0]);
        }),
    ).toThrow();
    expect(state.get()).toBe(snapshot);
    expect(notify).not.toHaveBeenCalled();
});

test("property filters follow exact addressed scalar writes through aliases, cycles and branch replacement", () => {
    type Row = { n: number; self?: Row };
    const shared: Row = { n: 0 };
    shared.self = shared;
    const store = createState({ left: shared, right: shared, other: { n: 0 } });
    const first = store.get();
    const seen: string[] = [];
    for (const path of ["left", "right.self.n", "right.n.more", "other.n", ""])
        store.subscribe(() => seen.push(path), { properties: [path] });
    const bound = store.at("left", "n");
    expect(bound.set(1)).toBe(true);
    expect(bound.set(1)).toBe(false);
    expect(seen).toEqual(["left", "right.self.n", "right.n.more", ""]);
    expect(first.right.n).toBe(0);
    store.update((d) => {
        d.right = { n: 10 };
    });
    seen.length = 0;
    bound.set(2);
    expect(seen).toEqual(["left", ""]);
    expect(store.get().right.n).toBe(10);
});

test("Map updates retain order and discard a known value change when later writes undo it", () => {
    const store = createState({
        map: new Map([
            ["a", 0],
            ["b", NaN],
        ]),
        n: 1,
    });
    const first = store.get();
    const seen: number[] = [];
    store.subscribe((s) => seen.push(s.n));
    expect(
        store.update((d) => {
            d.map.set("b", 1);
            d.map.set("b", NaN);
            d.n = 2;
            d.n = 1;
        }),
    ).toBe(false);
    expect(store.get()).toBe(first);
    expect(
        store.update((d) => {
            d.map.set("a", -0);
        }),
    ).toBe(true);
    expect(Object.is(store.get().map.get("a"), -0)).toBe(true);
    expect(
        store.update((d) => {
            d.map.delete("a");
            d.map.set("a", -0);
        }),
    ).toBe(true);
    expect([...store.get().map.keys()]).toEqual(["b", "a"]);
    expect([...first.map.keys()]).toEqual(["a", "b"]);
    expect(seen).toEqual([1, 1]);
});

test("pending scalar Map replacements preserve retained versions, subscribe order and iterator generations", () => {
    const store = createState({
        map: new Map<string, number | undefined>([
            ["a", undefined],
            ["b", 1],
        ]),
    });
    const first = store.get();
    const seen: (number | undefined)[] = [];
    store.at("map", { key: "a" }).subscribe((n) => seen.push(n));
    expect(
        store.update((d) => {
            d.map.set("a", undefined);
        }),
    ).toBe(false);
    store.update((d) => {
        d.map.set("a", 3);
        expect(store.get()).toBe(first);
    });
    const middle = store.get();
    expect(middle.map.get("a")).toBe(3);
    expect(first.map.get("a")).toBeUndefined();
    let iter!: IterableIterator<number | undefined>;
    store.update((d) => {
        d.map.set("b", 9);
        iter = store.live().map.values();
    });
    expect([...iter]).toEqual([3, 1]);
    expect([...store.get().map.values()]).toEqual([3, 9]);
    const live = store.live().map;
    const visited: (number | undefined)[] = [];
    live.forEach((v, k) => {
        visited.push(v);
        if (k === "a")
            store.update((d) => {
                d.map.set("b", 11);
            });
    });
    expect(visited).toEqual([3, 9]);
    expect(live.get("b")).toBe(11);
    expect(() =>
        store.update((d) => {
            d.map.set("a", 12);
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(seen).toEqual([3]);
    expect([...middle.map.values()]).toEqual([3, 1]);
});

test("materialized Map values participate in draft iteration and filtered root publication", () => {
    const store = createState({
        data: new Map([
            ["x", 1],
            ["y", 2],
        ]),
    });
    const saved = store.get();
    const seen: number[] = [];
    store.subscribe((s) => seen.push(s.data.get("x")!), {
        properties: ["data"],
    });
    store.update((d) => {
        d.data.set("x", 4);
        expect([...d.data.values()]).toEqual([4, 2]);
    });
    expect(
        store.update((d) => {
            d.data.set("x", 5);
            d.data.set("x", 4);
        }),
    ).toBe(false);
    expect(seen).toEqual([4]);
    expect(saved.data.get("x")).toBe(1);
});

test("scalar collection membership commits preserve order, held versions and no-op notifications", () => {
    const store = createState({
        ids: new Set([0, NaN, 2]),
        scores: new Map<number, number | undefined>([
            [0, undefined],
            [2, 1],
        ]),
    });
    const first = store.get();
    const seen: (boolean | undefined)[] = [];
    store.at("ids", { key: NaN }).subscribe((v) => seen.push(v));
    expect(
        store.update((d) => {
            d.ids.add(-0);
        }),
    ).toBe(false);
    expect(
        store.update((d) => {
            expect(d.ids.delete(NaN)).toBe(true);
        }),
    ).toBe(true);
    expect(
        store.update((d) => {
            expect(d.ids.delete(NaN)).toBe(false);
        }),
    ).toBe(false);
    store.update((d) => {
        d.ids.add(NaN);
    });
    expect([...store.get().ids]).toEqual([0, 2, NaN]);
    expect([...first.ids]).toEqual([0, NaN, 2]);
    expect(seen).toEqual([false, true]);
    expect(
        store.update((d) => {
            d.ids.delete(NaN);
            d.ids.add(NaN);
        }),
    ).toBe(false);
    store.update((d) => {
        d.scores.delete(0);
    });
    store.update((d) => {
        d.scores.set(-0, undefined);
    });
    expect([...store.get().scores.keys()]).toEqual([2, 0]);
    expect(first.scores.has(0)).toBe(true);
    const it = store.live().ids.values();
    expect(() =>
        store.update((d) => {
            d.ids.delete(2);
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    store.update((d) => {
        d.ids.delete(2);
    });
    expect([...it]).toEqual([0, 2, NaN]);
    expect([...store.get().ids]).toEqual([0, NaN]);
});

test("scanned historical numeric views preserve reflection, receiver and overlapping bytes", () => {
    const bytes = new ArrayBuffer(8192);
    const store = createState({
        values: new Float64Array(bytes, 16, 512),
        header: new DataView(bytes, 16),
    });
    store.update((d) => {
        d.values[0] = -0;
        d.values[511] = NaN;
    });
    const old = store.get(),
        v = old.values;
    let zeros = 0;
    for (let i = 0; i < v.length; i++) if (v[i] === 0) zeros++;
    expect(zeros).toBe(511);
    expect(Object.is(v[0], -0)).toBe(true);
    expect(Object.getPrototypeOf(v)).toBe(Float64Array.prototype);
    expect(Reflect.ownKeys(v)).toEqual(
        Array.from({ length: 512 }, (_, i) => String(i)),
    );
    expect(Object.getOwnPropertyDescriptor(v, "length")).toBeUndefined();
    expect(Object.getOwnPropertyDescriptor(v, "511")?.value).toBeNaN();
    expect(v.buffer).toBe(old.header.buffer);
    const key = Symbol("receiver");
    Object.defineProperty(Float64Array.prototype, key, {
        configurable: true,
        get() {
            return this;
        },
    });
    try {
        expect(Reflect.get(v, key)).toBe(v);
        expect(Reflect.get(v, key, old)).toBe(old);
    } finally {
        Reflect.deleteProperty(Float64Array.prototype, key);
    }
    expect(() => Reflect.set(v, 0, 4)).toThrow();
    expect(Reflect.preventExtensions(v)).toBe(false);
    expect(Reflect.defineProperty(v, "1", { value: 4 })).toBe(false);
    expect(() => Reflect.get(v, "fill")(2)).toThrow();
    expect(Reflect.get(v, "-0")).toBeUndefined();
    expect(v.subarray(510)[1]).toBeNaN();
    store.update((d) => {
        d.values[0] = 9;
    });
    expect(store.get().values[0]).toBe(9);
    const latest = store.get().values;
    for (const version of [latest, v, latest, v]) {
        let first = 0;
        for (let i = 0; i < version.length; i++) {
            const value = version[i];
            if (i === 0) first = value;
        }
        expect(Object.is(first, version === v ? -0 : 9)).toBe(true);
    }
    expect(Object.is(v[0], -0)).toBe(true);
});

test("every aliased draft expires after both commit and rollback", () => {
    const node = { n: 0 };
    const store = createState({
        one: node,
        two: { n: 0 },
        three: { n: 0 },
        alias: node,
    });
    const first = store.get();
    for (const abort of [true, false]) {
        const retained: { n: number }[] = [];
        const edit = () =>
            store.update((draft) => {
                retained.push(draft.one, draft.two, draft.three);
                expect(draft.alias).toBe(retained[0]);
                expect(draft.three).toBe(retained[2]);
                for (const view of retained) view.n++;
                if (abort) throw Error("cancel");
            });
        if (abort) expect(edit).toThrow("cancel");
        else edit();
        for (const view of retained) expect(() => view.n).toThrow(TypeError);
        const snapshot = store.get();
        expect(snapshot.alias).toBe(snapshot.one);
        expect([snapshot.one.n, snapshot.two.n, snapshot.three.n]).toEqual(
            abort ? [0, 0, 0] : [1, 1, 1],
        );
    }
    expect(first.one.n).toBe(0);
});

test("mixed collection edits publish once, keep old generations and roll back together", () => {
    const counts = new Map([
        ["a", 1],
        ["b", 2],
    ]);
    const store = createState({
        counts,
        alias: counts,
        active: new Set(["a", "b"]),
        revision: 0,
    });
    const live = store.live();
    const old = store.get();
    const seen: unknown[] = [];
    store
        .at("alias", { key: "a" })
        .subscribe((v) => seen.push([v, live.active.has("a"), live.revision]));
    store.at("active", { key: "b" }).subscribe(() => seen.push("wrong key"));
    const edit = (cancel: boolean) =>
        store.update((d) => {
            d.counts.set("a", 4);
            d.active.delete("a");
            d.revision++;
            expect(live.counts.get("a")).toBe(1);
            expect(live.active.has("a")).toBe(true);
            if (cancel) throw new Error("aborted");
        });
    expect(() => edit(true)).toThrow("aborted");
    expect(store.get()).toBe(old);
    expect(seen).toEqual([]);
    expect(edit(false)).toBe(true);
    expect(seen).toEqual([[4, false, 1]]);
    expect(store.get().counts.get("a")).toBe(4);
    expect([...store.get().active]).toEqual(["b"]);
    expect([...old.active]).toEqual(["a", "b"]);
    expect(old.counts.get("a")).toBe(1);
    expect(store.live().counts).toBe(live.alias);
    expect(counts.get("a")).toBe(1);
});

test("live traversal acquired during mixed edits stays on its original generation", () => {
    const store = createState({
        m: new Map([
            [1, 1],
            [2, 2],
        ]),
        s: new Set([1, 2]),
        t: new Set<number>(),
    });
    const live = store.live();
    let it!: IterableIterator<number>;
    const visited: number[] = [];
    live.s.forEach((v) => {
        visited.push(v);
        if (v === 1)
            store.update((d) => {
                d.m.set(2, 3);
                d.s.delete(2);
                d.t.add(3);
                it = live.m.values();
            });
    });
    expect(visited).toEqual([1, 2]);
    expect([...it]).toEqual([1, 2]);
    expect([...live.m.values()]).toEqual([1, 3]);
    expect([...live.s]).toEqual([1]);
    expect([...live.t]).toEqual([3]);
    expect(
        store.update((d) => {
            d.m.set(3, 5);
            d.s.add(3);
            d.t.delete(3);
            expect(d.m.get(3)).toBe(5);
            d.m.delete(3);
            d.s.delete(3);
            d.t.add(3);
        }),
    ).toBe(false);
    store.update((d) => {
        d.m.set(3, 5);
        d.s.add(3);
        d.t.add(4);
    });
    expect([...live.m.values()]).toEqual([1, 3, 5]);
    expect([...live.s]).toEqual([1, 3]);
    expect([...live.t]).toEqual([3, 4]);
});

test("finishing nested traversals does not release another live iterator", () => {
    const store = createState(
        new Map([
            [1, "a"],
            [2, "b"],
        ]),
    );
    const view = store.live();
    const pending = view.entries();
    expect(pending.next().value).toEqual([1, "a"]);
    expect([...view.keys()]).toEqual([1, 2]);
    expect(() =>
        view.forEach(() => {
            throw Error("stop");
        }),
    ).toThrow("stop");
    store.update((d) => {
        d.set(2, "new");
    });
    expect([...pending]).toEqual([[2, "b"]]);
    expect(view.get(2)).toBe("new");
});

test("mixed commits match native collection order, filtered delivery and retained generations", () => {
    let map = new Map<number, number | undefined>();
    let set = new Set<number>();
    const state = createState({ map, alias: map, set, step: 0 });
    const live = state.live();
    const keys = [NaN, -0, 4, 6, 2];
    const trace: number[] = [];
    const expected: number[] = [];
    state.subscribe((v) => trace.push(v.step), { properties: ["alias"] });
    const saved: (() => void)[] = [];
    for (let step = 1; step <= 80; step++) {
        const key = keys[step % keys.length];
        const value = step % 7 ? step : undefined;
        const add = step % 4 !== 0;
        const cancel = step % 9 === 0;
        const previous = state.get();
        const entries = [...map];
        const members = [...set];
        if (step % 10 === 0)
            saved.push(() => {
                expect([...previous.map]).toEqual(entries);
                expect([...previous.set]).toEqual(members);
            });
        const it = step % 3 === 0 ? live.map.entries() : undefined;
        const changed = add
            ? !map.has(key) || !Object.is(map.get(key), value)
            : map.has(key);
        const commit = () =>
            state.update((d) => {
                if (step % 2 === 0) d.step = step;
                if (add) d.map.set(key, value);
                else d.alias.delete(key);
                if (!d.set.delete(key)) d.set.add(key);
                if (step % 2 !== 0) d.step = step;
                if (step % 5 === 0) expect(d.alias.has(key)).toBe(add);
                if (cancel) throw Error("abort");
            });
        if (cancel) expect(commit).toThrow("abort");
        else {
            commit();
            map = new Map(map);
            set = new Set(set);
            if (add) map.set(key, value);
            else map.delete(key);
            if (set.has(key)) set.delete(key);
            else set.add(key);
            if (changed) expected.push(step);
        }
        if (it) expect([...it]).toEqual(entries);
        expect([...live.alias]).toEqual([...map]);
        expect([...state.get().set]).toEqual([...set]);
        expect(trace).toEqual(expected);
    }
    saved.forEach((check) => check());
});
