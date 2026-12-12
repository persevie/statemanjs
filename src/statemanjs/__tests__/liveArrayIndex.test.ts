/** @jest-environment node */
import { createState } from "../index";

function scan(rows: readonly unknown[]) {
    for (let pass = 0; pass < 4; pass++)
        for (let i = 0; i < rows.length; i++) void rows[i];
}

test("held rows stay protected and follow edits, moves and a second stable period", () => {
    const store = createState<{ id: number }[]>([]);
    const rows = store.live();
    store.update((d) => {
        d.push({ id: 1 }, { id: 2 }, { id: 3 });
    });
    scan(rows);
    const first = rows[0],
        old = store.get();
    expect(Object.getOwnPropertyDescriptor(rows, "0")!.value).toBe(first);
    expect(() => Reflect.set(rows, "0", {})).toThrow(/read-only/);
    expect(() => Reflect.deleteProperty(rows, "0")).toThrow(/read-only/);
    expect(Reflect.defineProperty(rows, "0", { value: {} })).toBe(false);
    expect(Reflect.setPrototypeOf(rows, null)).toBe(false);
    expect(Reflect.preventExtensions(rows)).toBe(false);
    expect(() => Reflect.set(first, "id", 100)).toThrow(/read-only/);
    expect(() =>
        store.update((d) => {
            d.reverse();
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(rows[0]).toBe(first);
    store.at(0, "id").set(7);
    expect(rows[0].id).toBe(7);
    expect(old[0].id).toBe(1);
    const seen: number[][] = [];
    store.subscribe(() => seen.push(rows.map((r) => r.id)));
    store.update((d) => {
        d.reverse();
    });
    expect(rows[2]).toBe(first);
    scan(rows);
    store.update((d) => {
        d.splice(1, 1);
    });
    expect(seen).toEqual([
        [3, 2, 7],
        [3, 7],
    ]);
    expect(rows[1]).toBe(first);
});

test("a forwarded object array can acquire scalar slots and receive later address writes", () => {
    const store = createState<(number | { id: number })[]>([
        { id: 1 },
        { id: 2 },
        { id: 3 },
    ]);
    const rows = store.live();
    scan(rows);
    store.update((d) => {
        d[0] = 1;
        d[1] = 2;
    });
    const a = store.at(0),
        b = store.at(1);
    const seen: unknown[][] = [];
    store.subscribe(() => seen.push([rows[0], rows[1]]));
    scan(rows);
    a.set(6);
    scan(rows);
    store.updateFields((set) => {
        set(a, 8);
        set(b, 9);
    });
    expect(seen).toEqual([
        [6, 2],
        [8, 9],
    ]);
});

test("holes, null prototypes, inherited receivers and cycles retain normal read semantics", () => {
    const sparse = new Array<{ id: number }>(3);
    sparse[0] = { id: 1 };
    sparse[2] = { id: 3 };
    const state = createState(sparse),
        rows = state.live();
    scan(rows);
    expect(1 in rows).toBe(false);
    const symbol = Symbol();
    const dense = createState([{ id: 1 }, { id: 2 }]).live();
    scan(dense);
    Object.defineProperty(Array.prototype, symbol, {
        configurable: true,
        get() {
            return this;
        },
    });
    try {
        expect(Reflect.get(dense, symbol)).toBe(dense);
        const receiver = {};
        expect(Reflect.get(dense, symbol, receiver)).toBe(receiver);
    } finally {
        Reflect.deleteProperty(Array.prototype, symbol);
    }
    const cycle: unknown[] = [];
    cycle.push(cycle, 2);
    Object.setPrototypeOf(cycle, null);
    const loop = createState(cycle).live();
    scan(loop);
    expect(Object.getPrototypeOf(loop)).toBeNull();
    expect(loop[0]).toBe(loop);
});
