import { createComputedState as derive, createState } from "../index";

test("an uneven diamond publishes one fully settled value", () => {
    const source = createState(1),
        left = source.createSelector((n) => 10 * n);
    const a = source.createSelector((n) => n + 1),
        b = derive(() => a.get() + 1, [a]),
        c = derive(() => b.get() + 1, [b]);
    const sum = derive(() => left.get() + c.get(), [left, c]);
    expect(sum.get()).toBe(14);
    const observed: number[] = [];
    sum.subscribe((n) => observed.push(n));
    source.set(2);
    expect(observed).toEqual([25]);
});

test("a failed computation leaves its sibling live and can recover", () => {
    const s = createState(0),
        broken = s.createSelector((n) => {
            if (n === 1) throw Error("failed");
            return n;
        });
    const sibling = s.createSelector((n) => n * 2);
    const seen: number[] = [],
        recovered: number[] = [];
    broken.subscribe((n) => recovered.push(n));
    sibling.subscribe((n) => seen.push(n));
    s.set(1);
    expect(() => broken.get()).toThrow("failed");
    s.set(2);
    expect(seen).toEqual([2, 4]);
    expect(recovered).toEqual([2]);
});

test("computed reads are current during source delivery and before a batch flush", async () => {
    const source = createState(0);
    const seen: number[] = [];
    source.subscribe(() => seen.push(double.get()));
    const double = source.createSelector((n) => 2 * n);
    double.get();
    source.set(1);
    expect(seen).toEqual([2]);
    const batched = createState(1, { batch: true }),
        next = batched.createSelector((n) => n + 1);
    expect(next.get()).toBe(2);
    batched.set(4);
    expect(next.get()).toBe(5);
    await Promise.resolve();
});

test("nested selections propagate in-place changes, detach on unsubscribe and refresh on demand", () => {
    const s = createState({ user: { id: 1 } });
    const user = s.createSelector((v) => v.user),
        id = derive(() => user.get().id, [user]);
    const seen: number[] = [];
    const stop = id.subscribe((n) => seen.push(n));
    s.update((v) => {
        v.user.id = 2;
    });
    expect(seen).toEqual([2]);
    stop();
    expect(s.getActiveSubscribersCount()).toBe(0);
    s.update((v) => {
        v.user.id = 3;
    });
    expect(id.get()).toBe(3);
    expect(s.getActiveSubscribersCount()).toBe(0);
});

test("computed snapshots initialize, refresh and detach without a prior get", () => {
    const s = createState(1),
        c = s.createSelector((n) => ({ n }));
    expect(c.copy()).toEqual({ n: 1 });
    s.set(2);
    const result = c.copy();
    expect(result.n).toBe(2);
    result.n = 10;
    expect(c.get().n).toBe(2);
});

test("computed objects own their data and reject invalid results before publication", () => {
    const source = createState(0);
    const outside = { counts: new Map([["ready", 1]]) };
    const projection = source.createSelector((version) =>
        version === 1
            ? {
                  get counts(): Map<string, number> {
                      throw Error("accessor ran");
                  },
              }
            : outside,
    );
    const values: number[] = [];
    const stop = projection.subscribe((current) => {
        values.push(current.counts.get("ready")!);
    });
    const initial = projection.get();
    outside.counts.set("ready", 2);
    expect(initial.counts.get("ready")).toBe(1);
    // @ts-expect-error The public type rejects this call; exercise the JavaScript guard.
    expect(() => initial.counts.set("ready", 3)).toThrow(/read-only/);
    source.set(1);
    expect(() => projection.get()).toThrow(/own data properties/);
    expect(values).toEqual([]);
    source.set(2);
    expect(values).toEqual([2]);
    expect(initial.counts.get("ready")).toBe(1);
    stop();
});

test("a computed selection preserves each protected row version", () => {
    const source = createState({ item: { qty: 1 } });
    const selection = source.createSelector((value) => value.item);
    const item = selection.get();
    expect(item).toBe(source.get().item);
    source.update((draft) => {
        draft.item.qty++;
    });
    expect(selection.get()).toBe(source.get().item);
    expect(selection.get().qty).toBe(2);
    expect(item.qty).toBe(1);
});

test("a computed historical row keeps its identity and remains isolated on reimport", () => {
    const source = createState(false);
    const history = createState([{ qty: 3 }, { qty: 5 }]).get();
    const selection = source.createSelector((next) => history[Number(next)]);
    expect(selection.get()).toBe(history[0]);

    const notices: unknown[] = [];
    const stop = selection.subscribe((value) => notices.push(value));
    expect(source.set(false)).toBe(false);
    expect(source.set(true)).toBe(true);
    expect(notices).toEqual([history[1]]);
    expect(selection.get()).toBe(history[1]);
    expect(Reflect.set(history[1], "qty", 100)).toBe(false);

    const copy = selection.copy();
    expect(Reflect.set(copy, "qty", 10)).toBe(true);
    const fork = createState({ left: history[1], right: history[1] });
    const old = fork.get();
    expect(fork.at("left", "qty").set(20)).toBe(true);
    expect(fork.live().left).toBe(fork.live().right);
    expect(fork.live().right.qty).toBe(20);
    expect(old.left.qty).toBe(5);
    expect(selection.get().qty).toBe(5);
    stop();
});

test("computed results reject active and revoked draft handles", () => {
    const store = createState({ row: { qty: 1 } });
    const source = createState(false);
    let escaped: { qty: number } | undefined;
    const selection = source.createSelector(() => escaped);
    expect(() =>
        store.update((draft) => {
            escaped = draft.row;
            draft.row.qty = 400;
            expect(() => selection.get()).toThrow(/draft can only be used/);
            throw new Error("abort");
        }),
    ).toThrow("abort");
    expect(() => selection.get()).toThrow(/draft can only be used/);
    expect(store.live().row.qty).toBe(1);
});

test("computed import continues from the first nested field without rereading descriptors", () => {
    const trace: string[] = [];
    let qtyReads = 0;
    const input = { qty: 0, child: { value: 1 }, later: 1 };
    input.child = new Proxy(input.child, {
        getPrototypeOf(child) {
            trace.push("child.prototype");
            input.later = 2;
            return Reflect.getPrototypeOf(child);
        },
    });
    const external = new Proxy(input, {
        getPrototypeOf(value) {
            trace.push("root.prototype");
            return Reflect.getPrototypeOf(value);
        },
        ownKeys(value) {
            trace.push("root.keys");
            return Reflect.ownKeys(value);
        },
        getOwnPropertyDescriptor(value, key) {
            trace.push(String(key));
            const descriptor = Reflect.getOwnPropertyDescriptor(value, key)!;
            if (key === "qty") descriptor.value = ++qtyReads;
            return descriptor;
        },
        get() {
            throw new Error("Use own descriptors to capture the result");
        },
    });
    const source = createState(0);
    const projection = source.createSelector(() => external);
    const result = projection.get();
    expect(trace).toEqual([
        "root.prototype",
        "root.keys",
        "qty",
        "child",
        "child.prototype",
        "later",
    ]);
    expect(result.qty).toBe(1);
    expect(result.child.value).toBe(1);
    expect(result.later).toBe(2);
    input.later = 9;
    expect(result.later).toBe(2);
});

test("a computed scalar record preserves its own fields and unwraps to a writable copy", () => {
    const root = createState(0);
    const marker = Symbol("marker");
    const input: { qty: number; [marker]?: string } = Object.assign(
        Object.create(null),
        { qty: 3 },
    );
    Object.defineProperty(input, marker, { value: "hidden" });
    const projection = root.createSelector(() => input);
    const value = projection.get();
    input.qty = 4;
    expect(value.qty).toBe(3);
    expect(Object.getPrototypeOf(value)).toBeNull();
    expect(Object.getOwnPropertyDescriptor(value, marker)).toMatchObject({
        value: "hidden",
        enumerable: false,
    });
    expect(Reflect.set(value, "qty", 5)).toBe(false);
    const copy = projection.copy();
    copy.qty = 5;
    expect(value.qty).toBe(3);
    expect(copy[marker]).toBe("hidden");
});

test("a source changed while computing is revalidated on the next read", () => {
    const source = createState(0);
    const current = derive(() => {
        const value = source.live();
        if (value === 0) source.set(1);
        return value;
    }, [source]);
    expect(current.get()).toBe(0);
    expect(current.get()).toBe(1);
    expect(current.getRevision!()).toBe(2);
});

test("a failed object conversion keeps the last published scalar for the comparator", () => {
    const source = createState(0);
    let result: number | number[] = 5;
    const previous: (number | number[])[] = [];
    const current = derive(() => result, [source], {
        defaultComparator: "custom",
        customComparator(a, b) {
            previous.push(a);
            return a === b;
        },
    });
    expect(current.get()).toBe(5);
    result = [];
    Object.defineProperty(result, 0, {
        get() {
            throw new Error("failed to read element");
        },
    });
    source.set(1);
    expect(() => current.get()).toThrow("Expected own data properties");
    result = [8];
    expect(current.get()).toEqual([8]);
    expect(previous).toEqual([5, 5]);
    expect(current.getRevision!()).toBe(2);
    expect(() => {
        (current.get() as number[])[0] = 9;
    }).toThrow();
});

test("the compute callback receives the computed store without looking up callable properties", () => {
    const source = createState(2);
    const receivers: unknown[] = [];
    const fn = new Proxy(
        function (this: unknown) {
            receivers.push(this);
            return source.live() * 3;
        },
        {
            get() {
                throw new Error("Unexpected callback property lookup");
            },
        },
    );
    const current = derive(fn, [source]);
    expect(current.get()).toBe(6);
    expect(receivers).toHaveLength(1);
    expect(receivers[0]).toBe(current);
});

test("a join sharing a root still compares branch revisions, including when a compute edits that root", () => {
    const root = createState(0),
        unrelated = createState(0);
    const decade = root.createSelector((n) => Math.floor(n / 10));
    const parity = root.createSelector((n) => n % 2);
    let calls = 0;
    const joined = derive(() => {
        calls++;
        const value = 10 * decade.get() + parity.get();
        if (value === 11) root.set(12);
        return value;
    }, [decade, parity]);
    expect(joined.get()).toBe(0);
    unrelated.set(1);
    root.set(2);
    expect(joined.get()).toBe(0);
    expect(calls).toBe(1);
    root.set(11);
    expect(joined.get()).toBe(11);
    expect(joined.get()).toBe(10);
    expect(calls).toBe(3);
});

test("projections sharing ordered inputs keep independent values and retry a failed branch read", () => {
    const left = createState(1),
        right = createState(2);
    let fail = false;
    const a = left.createSelector((n) => n * 10);
    const b = right.createSelector((n) => {
        if (fail) throw Error("branch unavailable");
        return n;
    });
    const sum = derive(() => a.get() + b.get(), [a, b]);
    const product = derive(() => a.get() * b.get(), [a, b]);
    const difference = derive(() => a.get() - b.get(), [a, b]);
    const reversed = derive(() => b.get() - a.get(), [b, a]);
    expect([
        sum.get(),
        product.get(),
        difference.get(),
        reversed.get(),
    ]).toEqual([12, 20, 8, -8]);
    right.set(3);
    expect(product.get()).toBe(30);
    left.set(4);
    fail = true;
    right.set(5);
    expect(() => difference.get()).toThrow("branch unavailable");
    fail = false;
    expect([
        difference.get(),
        product.get(),
        sum.get(),
        reversed.get(),
    ]).toEqual([35, 200, 45, -35]);
});

test("an independent input on a joined branch still invalidates a deeper graph", () => {
    const left = createState(0),
        right = createState(0);
    const mixed = derive(() => left.live() + right.live(), [left, right]);
    const first = derive(() => left.live() + 1, [left]);
    const second = derive(() => mixed.get() * 2, [mixed]);
    const end = derive(() => first.get() + second.get(), [first, second]);
    const seen: number[] = [];
    const stop = end.subscribe((v) => seen.push(v));
    right.set(3);
    left.set(2);
    expect(seen).toEqual([7, 13]);
    stop();
    expect(right.getActiveSubscribersCount()).toBe(0);
});

test("retrying an unavailable input with the same revision keeps joined values cached", () => {
    const left = createState(1),
        right = createState(0);
    let fail = false;
    const stable = right.createSelector(() => {
        if (fail) throw new Error("unavailable");
        return 3;
    });
    const calls = [0, 0, 0];
    const sums = calls.map((_, i) =>
        derive(() => {
            calls[i]++;
            return left.live() + stable.get();
        }, [left, stable]),
    );
    expect(sums.map((s) => s.get())).toEqual([4, 4, 4]);
    fail = true;
    right.set(1);
    for (const s of sums) expect(() => s.get()).toThrow("unavailable");
    fail = false;
    expect(sums.map((s) => s.get())).toEqual([4, 4, 4]);
    expect(calls).toEqual([1, 1, 1]);
});

test("a callable foreign store observes through its own subscription", () => {
    const unrelated = createState(1),
        actual = createState(2);
    const foreign = Object.assign(unrelated.getRevision!, {
        get: actual.live,
        subscribe: actual.subscribe,
        copy: actual.copy,
        getRevision: actual.getRevision,
        getActiveSubscribersCount: actual.getActiveSubscribersCount,
        unsubscribeAll: actual.unsubscribeAll,
    });
    const joined = derive(() => foreign.get() + 1, [foreign]);
    const leaf = derive(() => joined.get(), [joined]);
    const values: number[] = [];
    const stop = leaf.subscribe((n) => values.push(n));
    actual.set(5);
    expect(values).toEqual([6]);
    expect(unrelated.getActiveSubscribersCount()).toBe(0);
    stop();
    expect(actual.getActiveSubscribersCount()).toBe(0);
});

test("joins track a newer publication from a less frequently edited root", () => {
    const left = createState(0),
        right = createState(0),
        third = createState(0);
    const a = left.createSelector((n) => n + 1),
        b = left.createSelector((n) => n * 2);
    const c = right.createSelector((n) => n),
        d = third.createSelector((n) => n);
    const pair = derive(() => a.get() + b.get() + c.get(), [a, b, c]);
    const many = derive(
        () => a.get() + b.get() + c.get() + d.get(),
        [a, b, c, d],
    );
    const outer = derive(() => pair.get() + many.get(), [pair, many]);
    for (let i = 1; i <= 70; i++) left.set(i);
    expect(outer.get()).toBe(422);
    right.set(1);
    expect(outer.get()).toBe(424);
    third.set(3);
    expect(outer.get()).toBe(427);
    const seen: number[] = [];
    const stop = outer.subscribe((n) => seen.push(n));
    right.set(3);
    third.set(7);
    left.set(71);
    expect(seen).toEqual([431, 435, 441]);
    stop();
    expect(
        [left, right, third].map((s) => s.getActiveSubscribersCount()),
    ).toEqual([0, 0, 0]);
});

test("partially overlapping join registrations retain each distinct job and its wave order", () => {
    const root = createState(0),
        other = createState(1);
    const a = root.createSelector((n) => n + 1),
        b = root.createSelector((n) => n + 2);
    const c = other.createSelector((n) => n);
    const nodes = [
        [a, b],
        [a, c],
        [b, c],
        [a, b],
    ].map(([x, y]) => derive(() => x.get() + y.get(), [x, y]));
    const seen: number[] = [];
    const stops = nodes.map((node, i) => node.subscribe(() => seen.push(i)));
    expect(a.getActiveSubscribersCount()).toBe(3);
    expect(b.getActiveSubscribersCount()).toBe(3);
    root.set(1);
    expect(seen).toEqual([0, 1, 3, 2]);
    seen.length = 0;
    stops[1]();
    root.set(2);
    expect(seen).toEqual([0, 3, 2]);
    for (const stop of stops) stop();
    expect(root.getActiveSubscribersCount()).toBe(0);
});

test("an overridden source getter is called separately for native join listeners", () => {
    const root = createState(1),
        other = createState(0);
    const source = root.createSelector((n) => n);
    const read = vi.fn(source.get);
    source.get = read;
    const children = [1, 2, 3].map((i) =>
        derive(() => root.live() + i, [source, other]),
    );
    const stops = children.map((c) => c.subscribe(() => {}));
    read.mockClear();
    root.set(2);
    expect(read).toHaveBeenCalledTimes(3);
    for (const stop of stops) stop();
});

test("a writing observer and an ordinary observer receive the same committed root", () => {
    const store = createState({ n: 0 });
    const writer: { n: number }[] = [];
    const ordinary: { n: number }[] = [];
    const results: boolean[] = [];
    const stopWriter = store.subscribe((value) => {
        writer.push(value);
        // Committed at once; published after both observers received { n: 1 }.
        if (value.n === 1) results.push(store.set({ n: 2 }));
    });
    const stop = store.subscribe((value) => ordinary.push(value));
    expect(store.set({ n: 1 })).toBe(true);
    expect(results).toEqual([true]);
    expect(writer.map((value) => value.n)).toEqual([1, 2]);
    expect(ordinary).toHaveLength(2);
    expect(ordinary[0]).toBe(writer[0]);
    expect(ordinary[1]).toBe(writer[1]);
    expect(ordinary[1]).toBe(store.get());
    store.update((d) => {
        d.n++;
    });
    expect(writer[0].n).toBe(1);
    expect(ordinary[1].n).toBe(2);
    stop();
    stopWriter();
});

test("the first public registration after idle writes shares a pending batch with its replacement", async () => {
    const store = createState(0, { batch: true });
    store.set(1);
    store.unsubscribeAll();
    expect(store.getActiveSubscribersCount()).toBe(0);
    const first = vi.fn();
    const stop = store.subscribe(first);
    store.set(2);
    stop();
    const second = vi.fn();
    const off = store.subscribe(second);
    store.set(3);
    expect(second).not.toHaveBeenCalled();
    await Promise.resolve();
    expect(first).not.toHaveBeenCalled();
    expect(second.mock.calls).toEqual([[3]]);
    off();
    expect(store.getActiveSubscribersCount()).toBe(0);
});

test("a detached mixed computation follows writes behind an external store", () => {
    const hidden = createState(20);
    const native = createState(3);
    const foreign = {
        get: hidden.live,
        subscribe: hidden.subscribe,
        copy: hidden.copy,
        unsubscribeAll: hidden.unsubscribeAll,
        getActiveSubscribersCount: hidden.getActiveSubscribersCount,
    };
    const sum = derive(() => foreign.get() + native.live(), [foreign, native]);
    expect(sum.get()).toBe(23);
    hidden.set(21);
    expect(hidden.getActiveSubscribersCount()).toBe(0);
    expect(sum.get()).toBe(24);
    const seen: number[] = [];
    const stop = sum.subscribe((value) => seen.push(value));
    hidden.set(25);
    native.set(4);
    stop();
    expect(seen).toEqual([28, 29]);
    expect(hidden.getActiveSubscribersCount()).toBe(0);
});

test("joined revisions tolerate an inherited read-only function property", () => {
    const root = createState(2);
    const previous = Object.getOwnPropertyDescriptor(
        Function.prototype,
        "source",
    );
    Object.defineProperty(Function.prototype, "source", {
        value: "reserved",
        configurable: true,
        writable: false,
    });
    try {
        const left = root.createSelector((value) => value * 2);
        const right = root.createSelector((value) => value + 1);
        const total = derive(() => left.get() + right.get(), [left, right]);
        expect(total.get()).toBe(7);
        root.set(3);
        expect(total.get()).toBe(10);
    } finally {
        if (previous)
            Object.defineProperty(Function.prototype, "source", previous);
        else Reflect.deleteProperty(Function.prototype, "source");
    }
});
