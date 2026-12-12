import { createComputedState, createState } from "../index";

// Field names of the internal classes whose constructors assign fields
// and of the objects the application receives. `get`, `set`
// and `value` are left out: an accessor with such a name on
// `Object.prototype` breaks `Object.defineProperty` for every caller,
// because each descriptor object inherits it.
const fieldNames = [
    // OwnedStateCore
    "history",
    "rootKeys",
    "skippedKeys",
    "rowEdit",
    "skippedRows",
    "recordEdit",
    "branches",
    "arrayCapture",
    "graph",
    "revision",
    "trackingGeneration",
    "busy",
    "batch",
    "delivery",
    "sums",
    "addresses",
    "filteredPaths",
    "snapshotReader",
    "addressFields",
    "addressLocations",
    // OwnedSnapshot, ArrayCapture
    "versions",
    "leaves",
    "index",
    "separatedSparseBackings",
    "independentRoot",
    "reusesVersions",
    "touched",
    "seed",
    "source",
    // OwnedAddresses
    "observers",
    "byNode",
    "byField",
    "pending",
    "nextOrder",
    "withinDelivery",
    // ChangeDelivery
    "listeners",
    "filtered",
    "single",
    "ordered",
    "read",
    "onEmpty",
    // RootPair, RootSet
    "first",
    "second",
    "generation",
    "version",
    "previous",
    "roots",
    // OwnedSum, OwnedSums
    "members",
    "total",
    "exact",
    "key",
    "readers",
    "cleanup",
    // Owners, DictionaryHistory, RowOverlay
    "rows",
    "keys",
    "node",
    "root",
    "buckets",
    "owners",
    "base",
    "shape",
    // OwnedPaths, CollectionVersion
    "parents",
    "copy",
    "size",
    "map",
    "depth",
    "change",
    // StatemanjsService, StatemanjsComputedService
    "getRevision",
    "update",
    "at",
    "sumBy",
    "live",
    "updateFields",
    "subscribe",
    "unsubscribeAll",
    "getActiveSubscribersCount",
    "compute",
    "deps",
    "options",
    "observation",
    "allNative",
    "foreignRevision",
];

// Runs `work` while every field name above is an accessor of
// `Object.prototype`. A getter returns `undefined`, as a missing property
// would; a setter records the name instead of storing anything.
function withInheritedSetters(work: () => void) {
    const intercepted: string[] = [];
    const previous = new Map<string, PropertyDescriptor | undefined>();
    for (const name of fieldNames) {
        previous.set(
            name,
            Object.getOwnPropertyDescriptor(Object.prototype, name),
        );
        Object.defineProperty(Object.prototype, name, {
            configurable: true,
            get: () => undefined,
            set: () => {
                intercepted.push(name);
            },
        });
    }
    try {
        work();
    } finally {
        for (const [name, descriptor] of previous) {
            if (descriptor)
                Object.defineProperty(Object.prototype, name, descriptor);
            else Reflect.deleteProperty(Object.prototype, name);
        }
    }
    return intercepted;
}

test("constructors of state objects never reach inherited setters", () => {
    const seen: unknown[] = [];
    let results: unknown[] = [];
    const intercepted = withInheritedSetters(() => {
        // One key at the root: dictionary history and row overlay seeds.
        const store = createState({
            rows: {
                a: { n: 1, tags: [1, 2] },
                b: { n: 2, tags: [3] },
            } as Record<string, { n: number; tags: number[] }>,
        });
        const other = createState({
            list: [
                { done: false, qty: 1 },
                { done: true, qty: 2 },
            ],
            lookup: new Map([["k", 1]]),
            flags: new Set(["x"]),
        });
        const third = createState({ count: 0 });
        store.subscribe((value) => seen.push(value.rows.a.n));
        store.subscribe(() => seen.push("filtered"), {
            properties: ["rows.b.n"],
        });
        const address = store.at("rows", "a", "n");
        address.subscribe((n) => seen.push(["address", n]));
        const sum = other.sumBy("list", "qty");
        const pair = createComputedState(
            () => store.get().rows.a.n + third.get().count,
            [store, third],
        );
        const triple = createComputedState(
            () =>
                store.get().rows.a.n +
                other.get().list.length +
                third.get().count,
            [store, other, third],
        );
        pair.subscribe((value) => seen.push(["pair", value]));
        triple.subscribe((value) => seen.push(["triple", value]));

        store.get();
        store.update((draft) => {
            draft.rows.a.n = 5;
        });
        store.get();
        address.set(6);
        store.update((draft) => {
            draft.rows.c = { n: 7, tags: [] };
        });
        other.update((draft) => {
            draft.list[0].done = true;
            draft.lookup.set("k", 2);
            draft.flags.add("y");
        });
        third.update((draft) => {
            draft.count = 1;
        });
        results = [
            store.get().rows,
            store.get("rows", "c", "n"),
            other.get("list"),
            other.get().lookup.get("k"),
            other.get().flags.has("y"),
            sum.get(),
            pair.get(),
            triple.get(),
        ];
    });
    expect(intercepted).toEqual([]);
    expect(results).toEqual([
        {
            a: { n: 6, tags: [1, 2] },
            b: { n: 2, tags: [3] },
            c: { n: 7, tags: [] },
        },
        7,
        [
            { done: true, qty: 1 },
            { done: true, qty: 2 },
        ],
        2,
        true,
        3,
        7,
        9,
    ]);
    expect(seen).toContainEqual(["address", 6]);
    expect(seen).toContainEqual(["pair", 7]);
});

test("store objects keep their own data properties in declaration order", () => {
    const store = createState({ a: 1, list: [{ n: 1 }] });
    const computed = createComputedState(() => store.get().a, [store]);
    // The order and attributes of StatemanJS 2.0.0.
    expect(Reflect.ownKeys(store)).toEqual([
        "get",
        "getRevision",
        "set",
        "update",
        "at",
        "sumBy",
        "live",
        "updateFields",
        "subscribe",
        "unsubscribeAll",
        "getActiveSubscribersCount",
        "copy",
    ]);
    for (const target of [computed, store.sumBy("list", "n")])
        expect(Reflect.ownKeys(target)).toEqual([
            "compute",
            "deps",
            "options",
            "get",
            "getRevision",
            "copy",
            "observation",
            "allNative",
            "foreignRevision",
            "getActiveSubscribersCount",
            "unsubscribeAll",
            "subscribe",
        ]);
    for (const target of [store, computed])
        for (const key of Reflect.ownKeys(target))
            expect(Object.getOwnPropertyDescriptor(target, key)).toMatchObject({
                writable: true,
                enumerable: true,
                configurable: true,
            });
    expect(Object.getPrototypeOf(Object.getPrototypeOf(store))).toBe(
        Object.prototype,
    );
});
