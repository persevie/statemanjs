import { createState } from "../index";

test("ordinary writes, deletes and array callback edits report their changes", () => {
    const state = createState<{ extra?: number; rows: { n: number }[] }>({
        extra: 1,
        rows: [{ n: 1 }],
    });
    const seen: number[] = [];
    state.subscribe((s) => seen.push(s.rows[0].n));
    expect(
        state.update((s) => {
            delete s.extra;
        }),
    ).toBe(true);
    expect(
        state.update((s) =>
            s.rows.forEach((r) => {
                r.n++;
            }),
        ),
    ).toBe(true);
    state.update((s) => {
        s.rows = s.rows.filter((r) => r.n === 2);
    });
    expect(state.copy()).toEqual({ rows: [{ n: 2 }] });
    expect(seen).toEqual([1, 2, 2]);
});

test("nullable stores can change data kind and snapshots detach", () => {
    const state = createState<{ n: number } | null>(null);
    state.set({ n: 1 });
    state.update((s) => {
        s!.n++;
    });
    const snapshot = state.copy()!;
    snapshot.n = 99;
    expect(state.live()?.n).toBe(2);
    state.set(null);
    expect(state.copy()).toBeNull();
});

test("throwing updates roll back and close write permission", () => {
    const state = createState({ n: 0 });
    const seen: number[] = [];
    state.subscribe((s) => seen.push(s.n));
    expect(() =>
        state.update((s) => {
            s.n++;
            throw Error("interrupted");
        }),
    ).toThrow("interrupted");
    expect(seen).toEqual([]);
    expect(state.live().n).toBe(0);
    expect(state.update(() => {})).toBe(false);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        state.live().n = 9;
    }).toThrow();
});

test("branch filters follow committed aliases and cycles as links change", () => {
    type State = {
        clock: number;
        rows: { link: { qty: number }; back?: State }[];
        first: { qty: number };
        second: { qty: number };
    };
    const first = { qty: 1 };
    const store = createState<State>({
        clock: 0,
        rows: [{ link: first }],
        first,
        second: { qty: 10 },
    });
    const seen: number[] = [];
    store.subscribe((value) => seen.push(value.rows[0].link.qty), {
        properties: ["rows"],
    });
    store.update((draft) => {
        draft.clock++;
    });
    store.update((draft) => {
        draft.first.qty++;
    });
    store.update((draft) => {
        draft.rows[0].link = draft.second;
    });
    store.update((draft) => {
        draft.first.qty++;
    });
    store.update((draft) => {
        draft.second.qty++;
    });
    store.update((draft) => {
        draft.rows[0].back = draft;
    });
    store.update((draft) => {
        draft.clock++;
    });
    store.update((draft) => {
        delete draft.rows[0].back;
    });
    store.update((draft) => {
        draft.clock++;
    });
    expect(seen).toEqual([2, 10, 11, 11, 11, 11]);
});

test("branch filters refresh membership after Map and Set replace their object edges", () => {
    const first = { qty: 1 };
    const store = createState({
        clock: 0,
        map: new Map([["row", first]]),
        set: new Set([first]),
        first,
        second: { qty: 5 },
    });
    const map = vi.fn(),
        set = vi.fn();
    store.subscribe(map, { properties: ["map"] });
    store.subscribe(set, { properties: ["set"] });
    store.update((draft) => {
        draft.clock++;
    });
    store.update((draft) => {
        draft.map.set("row", draft.second);
        draft.set.delete(draft.first);
        draft.set.add(draft.second);
    });
    store.update((draft) => {
        draft.first.qty++;
    });
    store.update((draft) => {
        draft.second.qty++;
    });
    expect(map).toHaveBeenCalledTimes(2);
    expect(set).toHaveBeenCalledTimes(2);
});

test("property filters track replacements, segments, moves and surviving subscriptions", () => {
    const state = createState({
        user: { id: 1 },
        username: "old",
        rows: [{ id: 0 }, { id: 1 }],
    });
    const seen: number[] = [];
    state.subscribe((s) => seen.push(s.user.id), {
        properties: ["user.id"],
        notifyCondition: (s) => s.user.id < 3,
    });
    const root = vi.fn();
    state.subscribe(root, { properties: ["user"] });
    state.subscribe(() => {})();
    state.update((s) => {
        s.username = "new";
    });
    expect(root).not.toHaveBeenCalled();
    state.update((s) => {
        s.user = { id: 2 };
    });
    state.update((s) => {
        s.user.id = 3;
    });
    expect(seen).toEqual([2]);
    const indexed = vi.fn();
    state.subscribe(indexed, { properties: ["rows.0.id"] });
    expect(state.live().rows[0].id).toBe(0);
    state.update((s) => {
        s.rows.reverse();
    });
    indexed.mockClear();
    state.update((s) => {
        s.rows[1].id++;
    });
    expect(indexed).not.toHaveBeenCalled();
});

test("batching retains paths and schedules writes from callbacks for the next wave", async () => {
    const s = createState({ n: 0, other: 0 }, { batch: true });
    const observed: number[] = [];
    const other = vi.fn();
    s.subscribe((x) => observed.push(x.n));
    s.subscribe(other, { properties: ["other"] });
    s.subscribe((x) => {
        if (x.n === 1)
            queueMicrotask(() => {
                s.update((d) => {
                    d.n = 2;
                });
            });
    });
    s.update((d) => {
        d.n = 1;
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(observed).toEqual([1, 2]);
    expect(other).not.toHaveBeenCalled();
    const count = createState(0, { batch: true });
    const seen: number[] = [];
    count.subscribe((x) => seen.push(x));
    count.set(1);
    count.set(2);
    expect(seen).toEqual([]);
    await Promise.resolve();
    expect(seen).toEqual([2]);
});

test("throwing and removed listeners do not suppress remaining primitive subscribers", () => {
    const s = createState(0);
    let remove = () => {};
    const last = vi.fn();
    s.subscribe(() => {
        remove();
        throw Error("listener");
    });
    remove = s.subscribe(() => {
        throw Error("already removed");
    });
    s.subscribe(last);
    s.set(1);
    s.set(2);
    expect(last.mock.calls).toEqual([[1], [2]]);
    expect(s.getActiveSubscribersCount()).toBe(1);
});

test("collection traversal participates in ordinary update tracking", () => {
    const source = createState({ items: new Map([["one", { n: 0 }]]) });
    const listener = vi.fn();
    source.subscribe(listener, { properties: ["items"] });
    source.update((s) => {
        for (const value of s.items.values()) value.n++;
    });
    expect(source.live().items.get("one")?.n).toBe(1);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(() => {
        source.live().items.forEach((v) => {
            // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
            v.n++;
        });
    }).toThrow();
});

test("retained array elements track their current slot after a reorder", () => {
    const source = createState({ rows: [{ n: 0 }, { n: 1 }] });
    const first = source.live().rows[0];
    expect(source.live().rows.every((row, i, rows) => row === rows[i])).toBe(
        true,
    );
    source.update((s) => {
        s.rows.reverse();
    });
    const changed = vi.fn(),
        untouched = vi.fn();
    source.subscribe(changed, { properties: ["rows.1.n"] });
    source.subscribe(untouched, { properties: ["rows.0.n"] });
    source.update((draft) => {
        draft.rows[1].n++;
    });
    expect(first.n).toBe(1);
    expect(changed).toHaveBeenCalledTimes(1);
    expect(untouched).not.toHaveBeenCalled();
});

test("protected reductions preserve holes, receivers and initial values", () => {
    const raw = [{ n: 1 }, { n: 2 }, { n: 3 }];
    delete raw[1];
    const rows = createState(raw).live();
    expect(
        rows.reduceRight((total, r, i, arr) => {
            expect(arr).toBe(rows);
            expect(() => {
                // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
                r.n++;
            }).toThrow();
            return total + i + r.n;
        }, 0),
    ).toBe(6);
    expect(rows.reduce((first) => first)).toBe(rows[0]);
    expect(rows.reduce.call([{ n: 9 }], (v, r) => Number(v) + r.n, 0)).toBe(9);
});

test("overlapping indexed paths preserve order, segment boundaries and removals during delivery", () => {
    const source = createState({ a: { b: 0, bc: 0 }, other: 0 });
    const log: string[] = [];
    const watch = (tag: string, ...properties: string[]) =>
        source.subscribe(() => log.push(tag), { properties });
    watch("all");
    watch("both", "a", "a.b", "a.b");
    let remove = () => {};
    source.subscribe(
        () => {
            log.push("leaf");
            remove();
            watch("late", "a.b");
        },
        { properties: ["a.b"] },
    );
    watch("sibling", "a.bc");
    remove = watch("removed", "a");
    source.update((s) => {
        s.a.b++;
    });
    expect(log.splice(0)).toEqual(["all", "both", "leaf"]);
    source.update((s) => {
        s.a = { b: 4, bc: 1 };
    });
    expect(log.splice(0)).toEqual(["all", "both", "leaf", "sibling", "late"]);
    source.set({ a: { b: 5, bc: 1 }, other: 1 });
    expect(log).toEqual(["all", "both", "leaf", "sibling", "late", "late"]);
});

test("shift and reverse preserve guarded returns, sparse slots and exact filters", () => {
    const raw = [{ n: 0 }, { n: 1 }, { n: 2 }, { n: 3 }];
    delete raw[1];
    const store = createState({ rows: raw });
    const kept = store.live().rows[2];
    const removed = store.live().rows[0];
    const middle = vi.fn();
    store.subscribe(middle, { properties: ["rows.1.n"] });
    store.update(({ rows }) => {
        expect(rows.shift()!.n).toBe(removed.n);
        expect(0 in rows).toBe(false);
        expect(rows.reverse()).toBe(rows);
    });
    expect(2 in store.live().rows).toBe(false);
    expect(store.live().rows[0].n).toBe(3);
    expect(middle).toHaveBeenCalledTimes(1);
    store.update(({ rows }) => {
        rows[1].n++;
    });
    expect(kept.n).toBe(3);
    expect(middle).toHaveBeenCalledTimes(2);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        removed.n++;
    }).toThrow();
    // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
    expect(() => store.live().rows.shift()).toThrow();
});

test("invalid path registration leaves no partially installed filters", () => {
    const store = createState({ n: 1 });
    const listener = vi.fn();
    expect(() =>
        store.subscribe(listener, {
            properties: ["n", null as unknown as string],
        }),
    ).toThrow(TypeError);
    expect(store.getActiveSubscribersCount()).toBe(0);
    store.subscribe(() => {}, { properties: ["n"] });
    store.update((s) => {
        s.n++;
    });
    expect(listener).not.toHaveBeenCalled();
});

test("array records stay live and guarded across shape changes and retained references", () => {
    const store = createState({
        rows: [
            { id: 1, child: { n: 1 } },
            { id: 2, child: { n: 2 } },
        ],
    });
    const rows = store.live().rows;
    const first = rows[0];
    expect(rows.find((r) => r.id === 1)).toBe(first);
    const desc = Object.getOwnPropertyDescriptor(first, "child")!;
    expect(() => {
        desc.value.n++;
    }).toThrow();
    expect(() => Object.defineProperty(first, "extra", { value: 4 })).toThrow();
    expect(() => Reflect.deleteProperty(first, "id")).toThrow();
    const changes = vi.fn();
    store.subscribe(changes, { properties: ["rows.1.id"] });
    store.update((s) => {
        s.rows.reverse();
    });
    store.update(({ rows }) => {
        rows[1].id++;
    });
    expect(rows[1].id).toBe(2);
    expect(changes).toHaveBeenCalledTimes(2);
    expect(Object.keys(first)).toEqual(["id", "child"]);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        first.id++;
    }).toThrow();
});

test("sparse predicate traversal preserves direction, short-circuiting, and live edits", () => {
    const input = [2, 3, 4];
    delete input[1];
    const store = createState(input);
    const rows = store.live();
    const context = { visits: [] as number[] };
    expect(
        rows.some(function (this: typeof context, n, i, array) {
            expect(array).toBe(rows);
            this.visits.push(i);
            return n === 2;
        }, context),
    ).toBe(true);
    expect(context.visits).toEqual([0]);

    expect(rows.findIndex((n) => n === undefined)).toBe(1);
    expect(rows.findLastIndex((n) => n === 2)).toBe(0);
    expect(rows.findLast((n) => n !== undefined)).toBe(4);
    const seen: number[] = [];
    rows.forEach((n, i) => {
        seen.push(n);
        if (i === 0)
            store.update((v) => {
                v[1] = 3;
                v.push(5);
            });
    });
    expect(seen).toEqual([2, 3, 4]);
    expect(rows.every((n) => n < 4)).toBe(false);
});

test("a retained record follows its containing array when that array moves", () => {
    const store = createState({ pages: [[{ value: 0 }], [{ value: 10 }]] });
    const retained = store.live().pages[0][0];
    store.update(({ pages }) => {
        pages.reverse();
    });
    const oldSlot = vi.fn();
    const newSlot = vi.fn();
    store.subscribe(oldSlot, { properties: ["pages.0.0.value"] });
    store.subscribe(newSlot, { properties: ["pages.1.0.value"] });
    store.update(({ pages }) => {
        pages[1][0].value++;
    });
    expect(retained.value).toBe(1);
    expect(oldSlot).not.toHaveBeenCalled();
    expect(newSlot).toHaveBeenCalledTimes(1);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        retained.value++;
    }).toThrow();
});

test("a row descriptor returns the canonical guarded handle and follows reordering", () => {
    const store = createState([{ value: 0 }, { value: 1 }]);
    const rows = store.live();
    const handle = Object.getOwnPropertyDescriptor(rows, "0")!.value;
    expect(handle).toBe(rows[0]);
    expect(() => {
        handle.value++;
    }).toThrow();
    store.update((items) => {
        items.reverse();
    });
    const seen = vi.fn();
    store.subscribe(seen, { properties: ["1.value"] });
    store.update((draft) => {
        draft[1].value++;
    });
    expect(seen).toHaveBeenCalledTimes(1);
    expect(handle.value).toBe(1);
});

test("a numeric-looking named array key does not evict a different index", () => {
    const store = createState([{ value: 0 }, { value: 1 }]);
    const row = store.live()[1];
    store.update((rows) => {
        Reflect.set(rows, "01", 17);
    });
    expect(store.live()[1]).toBe(row);
    store.update((rows) => {
        Reflect.deleteProperty(rows, "01");
    });
    expect(store.live()[1]).toBe(row);
});

test("a moved slot reuses its guarded row, including both sides of a reverse", () => {
    const store = createState([{ n: 1 }, { n: 2 }, { n: 3 }]);
    const rows = store.live();
    const [first, second, third] = rows;
    store.update((v) => {
        v.reverse();
    });
    expect(rows[0]).toBe(third);
    expect(rows[2]).toBe(first);
    store.update((v) => {
        v.shift();
    });
    expect(rows[0]).toBe(second);
    expect(rows[1]).toBe(first);
    const seen = vi.fn();
    store.subscribe(seen, { properties: ["1.n"] });
    store.update((draft) => {
        draft[1].n++;
    });
    expect(first.n).toBe(2);
    expect(seen).toHaveBeenCalledTimes(1);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        first.n++;
    }).toThrow();
});

test("batched array intervals notify exact changed slots, including late observers", async () => {
    const a = { value: 1 },
        b = { value: 2 };
    const store = createState([a, a, b, b], { batch: true });
    const seen: string[] = [];
    for (const key of ["0.value", "1.value", "2.value", "3", "01", "length"]) {
        store.subscribe(() => seen.push(key), { properties: [key] });
    }
    store.update((rows) => {
        rows.shift();
    });
    store.subscribe(() => seen.push("late"), { properties: ["3.value"] });
    store.update((rows) => {
        rows.push(a);
    });
    await Promise.resolve();
    expect(seen).toEqual(["1.value", "3", "length", "late"]);
});

test("nested copies of managed rows publish only their current destination after a move", () => {
    const s = createState({
        board: {
            rows: [
                { id: 0, n: 0 },
                { id: 1, n: 0 },
            ],
        },
    });
    s.update((d) => {
        d.board = { rows: d.board.rows.slice() };
    });
    const rows = s.live().board.rows;
    const saved = rows[1];
    s.update((d) => {
        d.board.rows.reverse();
    });
    expect(rows[0]).toBe(saved);
    const hits: number[] = [];
    for (const index of [0, 1]) {
        s.subscribe(() => hits.push(index), {
            properties: [`board.rows.${index}.n`],
        });
    }
    s.update(({ board }) => {
        board.rows[0].n++;
    });
    expect(saved.n).toBe(1);
    expect(hits).toEqual([0]);
    expect(s.copy().board.rows.map((r) => r.n)).toEqual([1, 0]);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        saved.n++;
    }).toThrow();
});

test("a lone deep path matches only its own array ranges before and after adding a sibling", () => {
    const s = createState({ board: { rows: [{ n: 0 }, { n: 1 }, { n: 2 }] } });
    const hits: string[] = [];
    const watch = (path: string) =>
        s.subscribe(() => hits.push(path), { properties: [path, path] });
    const stop = watch("board.rows.1.n");
    s.update((d) => {
        d.board.rows.reverse();
    });
    expect(hits).toEqual([]);
    const sibling = watch("board.rows.0.n");
    s.update((d) => {
        d.board.rows.reverse();
    });
    expect(hits.splice(0)).toEqual(["board.rows.0.n"]);
    sibling();
    s.update((d) => {
        d.board.rows[1] = { n: 7 };
    });
    expect(hits.splice(0)).toEqual(["board.rows.1.n"]);
    stop();
    s.update((d) => {
        d.board.rows[1].n++;
    });
    expect(hits).toEqual([]);
});

test("numeric-looking array metadata stays separate from cached rows", () => {
    const raw = [{ n: 1 }];
    const names = [
        "00",
        "-0",
        "-1",
        "0.5",
        "4294967295",
        "4294967296",
        "constructor",
    ];
    for (const key of names)
        Object.defineProperty(raw, key, {
            configurable: true,
            writable: true,
            value: { n: 2 },
        });
    const store = createState(raw);
    const rows = store.live();
    const zero = rows[0];
    for (const name of names) {
        const meta = Reflect.get(rows, name) as { n: number };
        expect(meta.n).toBe(2);
        expect(() => {
            meta.n++;
        }).toThrow();
        store.update((draft) => {
            Reflect.get(draft, name).n++;
        });
        expect(meta.n).toBe(3);
        expect(zero.n).toBe(1);
        expect(rows[0]).toBe(zero);
    }
    expect(rows.length).toBe(1);
});

test("retained named descendants and nested lists follow their row across a reverse", () => {
    const row = (value: number) => ({
        detail: { value },
        items: [{ value }],
        other: { value },
    });
    const s = createState({ rows: [row(0), row(1)] });
    const saved = s.live().rows[1];
    const detail = saved.detail;
    const item = saved.items[0];
    expect(saved.other.value).toBe(1);
    expect(saved.detail).toBe(detail);
    s.update((d) => {
        d.rows.reverse();
    });
    const paths = [
        "rows.0.detail.value",
        "rows.0.items.0.value",
        "rows.1.detail.value",
        "rows.1.items.0.value",
    ];
    const delivered: string[] = [];
    for (const path of paths)
        s.subscribe(() => delivered.push(path), { properties: [path] });
    s.update(({ rows }) => {
        rows[0].detail.value++;
        rows[0].items[0].value++;
    });
    expect(delivered).toEqual(paths.slice(0, 2));
    expect(s.live().rows[0].detail).toBe(detail);
    expect(s.live().rows[0].items[0]).toBe(item);
    expect(s.copy().rows[0]).toEqual({
        detail: { value: 2 },
        items: [{ value: 2 }],
        other: { value: 1 },
    });
});

test("reattaching a saved single named child preserves its public identity", () => {
    const s = createState({ rows: [{ child: { value: 1 } }] });
    const row = s.live().rows[0];
    const saved = row.child;
    s.update(({ rows }) => {
        rows[0].child = { value: 0 };
        rows[0].child = saved;
    });
    expect(row.child).toBe(saved);
});

test("a saved list push notifies its current position after sorting the rows", () => {
    const s = createState({
        rows: [
            { id: 2, items: [1] },
            { id: 1, items: [2] },
        ],
    });
    const items = s.live().rows[0].items;
    s.update((state) => {
        state.rows.sort((a, b) => a.id - b.id);
    });
    const received: number[] = [];
    for (const index of [0, 1])
        s.subscribe(() => received.push(index), {
            properties: [`rows.${index}.items.length`],
        });
    // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
    expect(() => items.push(3)).toThrow();
    s.update(({ rows }) => {
        expect(rows[1].items.push(3)).toBe(2);
    });
    expect(received).toEqual([1]);
    expect(s.live().rows[1].items.slice()).toEqual([1, 3]);
});

test("retained Map methods, entries and iterators use the collection's live address", () => {
    const s = createState({
        rows: [
            { id: 2, meta: new Map([["entry", { n: 0 }]]) },
            { id: 1, meta: new Map<string, { n: number }>() },
        ],
    });
    const map = s.live().rows[0].meta;
    // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
    const write = map.set;
    const saved = map.get("entry")!;
    const entries = map.values();
    s.update((d) => {
        d.rows.sort((a, b) => a.id - b.id);
    });
    const received: number[] = [];
    for (const i of [0, 1])
        s.subscribe(() => received.push(i), { properties: [`rows.${i}.meta`] });
    expect(() => write("new", { n: 1 })).toThrow();
    s.update(({ rows }) => {
        rows[1].meta.set("new", { n: 1 });
    });
    s.update(({ rows }) => {
        rows[1].meta.get("entry")!.n++;
    });
    const iterated = entries.next().value!;
    expect(iterated).toBe(saved);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        iterated.n++;
    }).toThrow();
    s.update(({ rows }) => {
        rows[1].meta.get("entry")!.n++;
    });
    expect(received).toEqual([1, 1, 1]);
    expect(s.live().rows[1].meta.get("entry")!.n).toBe(2);
});

test("stable sorting preserves each row identity and aliased subscriptions", () => {
    const shared = { rank: 4, count: 0 };
    const state = createState([
        { rank: 1, count: 0 },
        shared,
        shared,
        { rank: 2, count: 0 },
    ]);
    const saved = Array.from(state.live());
    const calls: number[] = [];
    for (let i = 0; i < saved.length; i++)
        state.subscribe(() => calls.push(i), {
            properties: [String(i) + ".count"],
        });
    state.update((rows) => {
        expect(rows.sort((a, b) => a.rank - b.rank)).toBe(rows);
    });
    expect(calls).toEqual([1, 3]);
    for (const [i, source] of [0, 3, 1, 2].entries())
        expect(state.live()[i]).toBe(saved[source]);
    calls.length = 0;
    state.update((draft) => {
        draft[2].count++;
    });
    expect(calls).toEqual([2, 3]);
    expect(saved[1].count).toBe(1);
    expect(() => {
        // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
        saved[1].count++;
    }).toThrow();
});

test("a comparator can sort again or throw without affecting later assignments", () => {
    const state = createState([{ n: 3 }, { n: 2 }, { n: 1 }]);
    const saved = Array.from(state.live());
    let compared = false;
    expect(() =>
        state.update((rows) => {
            rows.sort(() => {
                if (!compared) {
                    compared = true;
                    rows.sort((left, right) => left.n - right.n);
                }
                throw Error("comparison stopped");
            });
        }),
    ).toThrow("comparison stopped");
    expect(Array.from(state.live(), (r) => r.n)).toEqual([3, 2, 1]);
    expect(state.live()[0]).toBe(saved[0]);
    state.update((rows) => {
        rows[0] = rows[1];
    });
    expect(state.live()[0]).toBe(state.live()[1]);
    expect(state.live()[0].n).toBe(2);
});

test("reappending retained rows preserves shared identity and notifies each changed address", () => {
    const shared = { n: 0 };
    const state = createState([shared, shared, { n: 1 }]);
    const [first, second, third] = state.live();
    state.update((rows) => {
        rows.length = 0;
        rows.push(third, second, first, first);
    });
    const rows = state.live();
    expect(rows[0]).toBe(third);
    expect(rows[1]).toBe(second);
    expect(rows[2]).toBe(first);
    expect(rows[3]).toBe(first);
    const seen: number[] = [];
    for (const i of [0, 1, 2, 3])
        state.subscribe(() => seen.push(i), { properties: [i + ".n"] });
    state.update((draft) => {
        draft[1].n++;
    });
    expect(first.n).toBe(1);
    expect(seen).toEqual([1, 2, 3]);
});

test("rows captured by forEach retain their identity and address after reassembly", () => {
    const state = createState(Array.from({ length: 35 }, (_, n) => ({ n })));
    const saved: { n: number }[] = [];
    state.live().forEach((row) => saved.push(row));
    state.update((rows) => {
        rows.length = 0;
        rows.push(...saved.slice().reverse());
    });

    saved.forEach((row, i) => {
        expect(state.live()[saved.length - 1 - i]).toBe(row);
    });
    const changed: number[] = [];
    for (const index of [0, saved.length - 1])
        state.subscribe(() => changed.push(index), {
            properties: [index + ".n"],
        });
    state.update((draft) => {
        draft[saved.length - 1].n++;
    });
    expect(saved[0].n).toBe(1);
    expect(changed).toEqual([saved.length - 1]);
    expect(() => saved[0].n++).toThrow();
});

test("rotating repeated aliases preserves the live handle at both positions", () => {
    const shared = { n: 0 };
    const state = createState([shared, shared]);
    const head = state.live()[0];
    state.update((rows) => rows.push(rows.shift()!));
    expect(state.live()[0]).toBe(head);
    expect(state.live()[1]).toBe(head);
});

test("reinserted rows retain their position with read-only ambient metadata names", () => {
    const state = createState(Array.from({ length: 100 }, (_, id) => ({ id })));
    const first = state.live()[0];
    const key = "checkSparseShift";
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
    try {
        Object.defineProperty(Object.prototype, key, {
            configurable: true,
            value: false,
            writable: false,
        });
        state.update((rows) => rows.push(rows.shift()!));
        state.update((rows) => rows.push(rows.shift()!));
    } finally {
        if (previous) Object.defineProperty(Object.prototype, key, previous);
        else Reflect.deleteProperty(Object.prototype, key);
    }
    expect(state.live()[98]).toBe(first);
});

test("removing a filter after its compressed branch splits preserves later listeners", () => {
    const state = createState({ rows: [{ value: 0, label: "" }] });
    const events: string[] = [];
    const first = state.subscribe(() => events.push("first"), {
        properties: ["rows.0.value"],
    });
    state.subscribe(() => events.push("label"), {
        properties: ["rows.0.label"],
        protect: true,
    });
    const same = state.subscribe(() => events.push("same"), {
        properties: ["rows.0.value"],
    });
    first();
    state.update(({ rows }) => {
        rows[0].value++;
    });
    expect(events.splice(0)).toEqual(["same"]);
    state.unsubscribeAll();
    state.subscribe(() => events.push("new"), { properties: ["rows.0.value"] });
    same();
    state.update(({ rows }) => {
        rows[0].label = "x";
        rows[0].value++;
    });
    expect(events).toEqual(["label", "new"]);
});

test("typed-array callbacks receive the live guarded column and the supplied accumulator", () => {
    const store = createState({
        column: new Uint32Array([2, 4, 6]),
        count: { n: 0 },
    });
    const { column, count } = store.live();
    const calls: number[] = [];
    const result = column.reduceRight((acc, n, i, source) => {
        expect(source).toBe(column);
        expect(acc).toBe(count);
        calls.push(i);
        expect(() => {
            // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
            source[i] = n + 1;
        }).toThrow();
        return acc;
    }, count);
    expect(result).toBe(count);
    expect(calls).toEqual([2, 1, 0]);
    let saved: typeof column | undefined;
    const context = {};
    const mapped = column.map(function (this: unknown, n, _i, source) {
        expect(this).toBe(context);
        saved = source;
        return n + 1;
    }, context);
    expect(Array.from(mapped)).toEqual([3, 5, 7]);
    expect(saved).toBe(column);
    expect(() => {
        // @ts-expect-error The captured view remains protected outside the visitor.
        saved![0]++;
    }).toThrow();
    store.update((draft) => {
        draft.column[0]++;
    });
    expect(column[0]).toBe(3);
});

test("a typed-array visitor preserves its context and ignores callback.call", () => {
    const input = new Uint16Array([4, 7]);
    const column = createState(input).live();
    const context = { values: [] as number[] };
    function collect(
        this: typeof context,
        value: number,
        i: number,
        source: typeof column,
    ) {
        expect(source).toBe(column);
        this.values.push(value + i);
    }
    Object.defineProperty(collect, "call", {
        get() {
            throw new Error("Unexpected callback property read");
        },
    });
    column.forEach(collect, context);
    expect(context.values).toEqual([4, 8]);
});

test("typed at lookups honor the public receiver across nested and throwing scans", () => {
    const input = new Uint16Array([7, 8]);
    const store = createState({ ids: new Uint32Array([0, 1]), input });
    const { ids, input: values } = store.live();
    let held = values.at;
    ids.forEach((i) => {
        held = values.at;
        expect(() =>
            ids.some(() => {
                throw new Error("stop");
            }),
        ).toThrow("stop");
        expect(values.at(i)).toBe(i + 7);
    });
    store.update((draft) => {
        draft.input[1] = 19;
    });
    expect(held(-1.8)).toBe(19);
    expect(held(2)).toBeUndefined();
});

test("a retained Map and a named child keep their own locations across root replacement", () => {
    const row = { value: 1 };
    const map = new Map([["row", row]]);
    const parent = { nested: row };
    const store = createState<typeof row | typeof map | typeof parent>(map);
    const retainedMap = store.live() as typeof map;

    store.set(parent);
    const retainedParent = store.live() as typeof parent;
    store.set(row);
    const member = retainedMap.get("row");
    const child = retainedParent.nested;
    const root = store.live();

    expect(member).not.toBe(root);
    expect(child).not.toBe(root);
    expect(() => {
        child.value = 2;
    }).toThrow();

    store.set(map);
    store.set(row);
    expect(store.set(member!)).toBe(true);
    expect(store.live()).toBe(member);
    expect(() => {
        member!.value = 2;
    }).toThrow();
    expect(row.value).toBe(1);
});

test("array symbol properties point to protected owned values", () => {
    const symbol = Symbol("selected");
    const input = [{ value: 3 }, { value: 5 }];
    Object.defineProperty(input, symbol, { value: input[1] });
    const store = createState(input);
    const rows = store.live();
    const held = rows[0];
    const selected = Reflect.get(rows, symbol);
    expect(selected).toBe(rows[1]);
    expect(selected.value).toBe(5);
    expect(() => {
        selected.value = 8;
    }).toThrow();
    input[0] = { value: 7 };
    expect(rows[0].value).toBe(3);
    expect(held.value).toBe(3);
});
