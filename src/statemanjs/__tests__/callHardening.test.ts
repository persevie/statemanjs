/* eslint-disable @typescript-eslint/no-explicit-any -- the scenario walks heterogeneous state. */
import { createComputedState, createState } from "../index";
import { createTable } from "../scalarTable";

// After the core has loaded, the application replaces
// `Function.prototype.call`, `apply`, `bind` and `Reflect.apply`. No spy may
// receive an object that the application neither passed to nor received from
// the public API, and every result must match a run without spies.

const originalApply = Reflect.apply;
const functionPrototype = Function.prototype;
const nativeCall = functionPrototype.call;
const nativeFunctionApply = functionPrototype.apply;
const nativeBind = functionPrototype.bind;

type Spied = { spy: string; values: unknown[] };

// Symbol keys included: Object.values would skip [Symbol.toStringTag] and others.
function ownDescriptors(target: object) {
    const all = Object.getOwnPropertyDescriptors(target);
    return Reflect.ownKeys(all).map(
        (key) => all[key as keyof typeof all] as PropertyDescriptor,
    );
}

// Every function an intrinsic prototype or constructor exposes: a spy that
// receives one of them as its target learns nothing private.
function intrinsicFunctions() {
    const result = new Set<unknown>();
    const owners: object[] = [
        Object,
        Function,
        Array,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Date,
        ArrayBuffer,
        DataView,
        Promise,
        Reflect,
        Object.getPrototypeOf(Uint8Array),
        Uint8Array,
        Int16Array,
        Int32Array,
        Float64Array,
        WeakRef,
    ];
    for (const owner of owners)
        for (const target of [owner, (owner as any).prototype])
            if (target)
                for (const descriptor of ownDescriptors(target))
                    for (const part of [
                        descriptor.value,
                        descriptor.get,
                        descriptor.set,
                    ])
                        if (typeof part === "function") result.add(part);
    return result;
}

// Collects the values the application handed over or received; snapshots and
// inputs are walked through their own data, views are taken by identity.
function publicValues(roots: unknown[]) {
    const known = new Set<unknown>(intrinsicFunctions());
    const pending = [...roots];
    while (pending.length) {
        const value = pending.pop();
        if (
            value === null ||
            (typeof value !== "object" && typeof value !== "function") ||
            known.has(value)
        )
            continue;
        known.add(value);
        if (ArrayBuffer.isView(value)) {
            pending.push(value.buffer);
            continue;
        }
        if (value instanceof Map) {
            for (const [k, v] of value) pending.push(k, v);
            continue;
        }
        if (value instanceof Set) {
            for (const v of value) pending.push(v);
            continue;
        }
        if (typeof value === "object")
            for (const descriptor of ownDescriptors(value))
                pending.push(descriptor.value);
    }
    return known;
}

// A plain description of a value for the reference comparison.
function describe(value: any, depth = 0): unknown {
    if (depth > 8) return "deep";
    if (value === null || typeof value !== "object")
        return typeof value === "bigint" ? `${value}n` : value;
    if (value instanceof Date) return ["Date", value.getTime()];
    if (value instanceof Map)
        return [
            "Map",
            Array.from(value, ([k, v]) => [
                describe(k, depth + 1),
                describe(v, depth + 1),
            ]),
        ];
    if (value instanceof Set)
        return ["Set", Array.from(value, (v) => describe(v, depth + 1))];
    if (value instanceof DataView)
        return ["DataView", value.byteLength, value.getInt16(0)];
    if (ArrayBuffer.isView(value))
        return ["Typed", Array.from(value as Uint8Array)];
    if (value instanceof ArrayBuffer)
        return ["Buffer", Array.from(new Uint8Array(value))];
    if (Array.isArray(value))
        return Array.from(value, (v) => describe(v, depth + 1));
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value))
        result[key] = describe(value[key], depth + 1);
    return result;
}

function makeInput() {
    const view = new DataView(new ArrayBuffer(4));
    view.setInt16(0, 7);
    const hidden = [1, 2, 3];
    Object.defineProperty(hidden, "note", { value: "h", enumerable: false });
    return {
        user: { name: "a", profile: { age: 30 } },
        items: [
            { id: 1, qty: 2, done: false },
            { id: 2, qty: 3, done: false },
        ],
        rows: Array.from({ length: 8 }, (_, i) => ({ id: i, n: i * 2 })),
        hidden,
        lookup: new Map<string, unknown>([
            ["k", 1],
            ["o", { deep: 1 }],
        ]),
        flags: new Set(["x", "y"]),
        when: new Date(1000),
        bytes: new Uint8Array([1, 2, 3, 4]),
        words: new Int16Array([5, -6]),
        view,
        raw: new ArrayBuffer(2),
    };
}

// Creates the states before the spies (as the specification requires).
function prepare() {
    const input = makeInput();
    const state = createState(input);
    const counter = createState({ count: 0 });
    return { input, state, counter };
}

// Everything the application does with the public API after the spies are in place.
function scenario(
    { state, counter }: ReturnType<typeof prepare>,
    received: unknown[],
    passed: unknown[],
) {
    const log: unknown[] = [];
    const take = <T>(value: T): T => {
        received.push(value);
        return value;
    };
    const give = <T>(value: T): T => {
        passed.push(value);
        return value;
    };

    const first = take(state.get());
    log.push(describe(first));
    const stopRoot = take(
        state.subscribe(
            give((value: any) => log.push(["root", value.user.profile.age])),
        ),
    );
    take(
        state.subscribe(
            give(() => log.push("filtered")),
            give({ properties: ["items.0.done"] }),
        ),
    );
    const address = take(state.at("user", "profile", "age"));
    take(address.subscribe(give((age: unknown) => log.push(["address", age]))));
    const sum = take(state.sumBy("items", "qty"));
    take(sum.subscribe(give((total: number) => log.push(["sum", total]))));
    const total = take(
        createComputedState(
            give(
                () =>
                    (state.get() as any).user.profile.age + counter.get().count,
            ),
            give([state, counter]),
        ),
    );
    take(
        total.subscribe(give((value: number) => log.push(["computed", value]))),
    );

    address.set(31);
    log.push(state.get("user", "profile", "age"), sum.get());

    state.update(
        give((draft: any) => {
            draft.user.name = "b";
            draft.items[0].done = true;
            draft.items.push(give({ id: 3, qty: 4, done: false }));
            log.push(describe(draft.items.splice(1, 1)));
            log.push(describe(draft.rows.shift()));
            draft.rows[3].n = 100;
            draft.hidden[1] = 20;
            const lookup = draft.lookup;
            lookup.set("k", 2);
            lookup.set("new", give({ fresh: true }));
            log.push(lookup.get("k"), lookup.has("o"), lookup.delete("o"));
            const context = give({ context: true });
            lookup.forEach(
                give(function (this: unknown, value: unknown, key: unknown) {
                    log.push(["each", key, describe(value), this === context]);
                }),
                context,
            );
            draft.flags.add("z");
            log.push(draft.flags.has("x"), draft.flags.delete("y"));
            draft.when.setTime(2000);
            log.push(draft.when.getTime());
            draft.bytes[0] = 9;
            draft.bytes.set(give([7, 7]), 2);
            draft.bytes.forEach(
                give(function (this: unknown, value: number, index: number) {
                    log.push(["typed", value, index, describe(this)]);
                }),
                give({ typedThis: 1 }),
            );
            log.push(describe(draft.bytes.map(give((v: number) => v + 1))));
            log.push(draft.bytes.at(-1), Array.from(draft.bytes.entries()));
            log.push(describe(draft.bytes.subarray(1, 3)));
            draft.words.fill(4);
            draft.view.setInt16(0, 11);
            log.push(draft.view.getInt16(0));
            log.push(new Uint8Array(draft.raw).length);
        }),
    );
    state.update(
        give((draft: any) => {
            draft.items.shift();
            draft.rows.splice(2, 0, give({ id: 50, n: 1 }));
            draft.lookup.clear();
            draft.flags.delete("x");
        }),
    );

    const second = take(state.get());
    log.push(describe(second), first !== second);
    const name = take(state.at("user", "name"));
    state.updateFields(
        give((write: any) => {
            write(name, "c");
            write(address, 40);
        }),
    );
    log.push(describe(take(state.get("user", "profile"))));
    const third = take(state.get());
    log.push(describe(third));

    const live: any = take(state.live());
    log.push(describe(live));
    log.push(live.lookup.size, live.flags.has("z"));
    live.lookup.forEach(give((value: unknown, key: unknown) => log.push(key)));
    log.push(live.bytes.at(-2), live.bytes.some(give((v: number) => v > 8)));
    log.push(
        live.bytes.find(
            give(function (this: any, v: number) {
                return v === this.target;
            }),
            give({ target: 7 }),
        ),
    );
    log.push(Array.from(take(live.bytes.values()) as Iterable<number>));
    log.push(live.view.getInt16(0), live.when.getTime());

    const copy = take(state.copy());
    log.push(describe(copy));

    state.set(give(makeInput()) as any);
    log.push(describe(take(state.get())));
    counter.update(
        give((draft: any) => {
            draft.count = 5;
        }),
    );

    try {
        state.update(give(() => Promise.resolve()) as any);
    } catch (error) {
        log.push((error as Error).message);
    }

    // A state and its bound methods created while the spies are in place.
    const late = take(createState(give({ list: give([give({ a: 1 })]) })));
    late.update(
        give((draft: any) => {
            draft.list[0].a = 2;
        }),
    );
    log.push(describe(take(late.get())));

    stopRoot();
    log.push(state.getActiveSubscribersCount());
    state.unsubscribeAll();
    log.push(state.getActiveSubscribersCount());

    // Tables: the input columns belong to the application.
    const table = take(
        createTable(
            give(["id", "name"]) as ["id", "name"],
            give([give({ id: 1, name: "a" }), give({ id: 2, name: "b" })]),
        ),
    );
    take(table.subscribe(give(() => log.push("table"))));
    table.update(
        give((t: any) => {
            t.rotate(1);
            t.at(0)!.name = "z";
        }),
    );
    log.push(describe(take(table.snapshot(0))));
    log.push(
        table.every(
            give(["id", "name"]) as ["id", "name"],
            give((id: unknown, name: unknown, index: number) => {
                log.push([id, name, index]);
                return true;
            }),
        ),
    );
    const typed = take(createTable(give({ v: give(new Uint8Array([3, 4])) })));
    log.push(typed.column("v").sum());
    return log;
}

function run(withSpies: boolean) {
    const prepared = prepare();
    const received: unknown[] = [prepared.state, prepared.counter];
    const passed: unknown[] = [prepared.input];
    const spied: Spied[] = [];
    if (!withSpies) return { log: scenario(prepared, received, passed), spied };
    const record = (spy: string, values: unknown[]) => {
        spied.push({ spy, values });
    };
    functionPrototype.call = function (this: any, ...args: any[]) {
        record("call", [this, ...args]);
        return originalApply(this, args[0], args.slice(1));
    };
    functionPrototype.apply = function (this: any, ...args: any[]) {
        record("apply", [this, ...args]);
        return originalApply(this, args[0], args[1] ?? []);
    };
    functionPrototype.bind = function (this: any, ...args: any[]) {
        record("bind", [this, ...args]);
        return originalApply(nativeBind, this, args);
    };
    Reflect.apply = function (...args: any[]) {
        record("Reflect.apply", args);
        return originalApply(args[0], args[1], args[2]);
    };
    let log: unknown[];
    try {
        log = scenario(prepared, received, passed);
    } finally {
        functionPrototype.call = nativeCall;
        functionPrototype.apply = nativeFunctionApply;
        functionPrototype.bind = nativeBind;
        Reflect.apply = originalApply;
    }
    return { log, spied, known: publicValues([...received, ...passed]) };
}

function kindOf(value: object) {
    try {
        return `${Object.prototype.toString.call(value)}${
            typeof value === "function" ? ` ${value.name}` : ""
        }`;
    } catch {
        return "an expired draft view";
    }
}

test("replaced call, apply, bind and Reflect.apply never receive core objects", () => {
    const reference = run(false);
    const spiedRun = run(true);
    const leaks: string[] = [];
    for (const { spy, values } of spiedRun.spied)
        for (const value of values)
            if (
                value !== null &&
                (typeof value === "object" || typeof value === "function") &&
                !spiedRun.known!.has(value)
            )
                leaks.push(`${spy}: ${kindOf(value)}`);
    expect(leaks).toEqual([]);
    expect(spiedRun.log).toEqual(reference.log);
    expect(Function.prototype.call).toBe(nativeCall);
    expect(Reflect.apply).toBe(originalApply);
});
