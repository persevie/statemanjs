/** @jest-environment node */
import { createState } from "../index";

test("moves through ordinary splice preserve aliases, expired drafts, history, rollback and delivery", () => {
    const shared = { id: 2 };
    const state = createState({
        left: [{ id: 1 }, shared, shared],
        right: [{ id: 3 }],
    });
    const first = state.get();
    const live = state.live().left[1];
    const listener = vi.fn();
    state.subscribe(listener);
    let expired: { id: number };
    const move = (d: { left: { id: number }[]; right: { id: number }[] }) => {
        const [row] = d.left.splice(1, 1);
        expired = row;
        expect(row).toBe(d.left[1]);
        d.right.splice(0, 0, row);
        row.id++;
    };
    expect(() =>
        state.update((d) => {
            move(d);
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(() => expired.id).toThrow();
    expect(state.get()).toBe(first);
    expect(listener).not.toHaveBeenCalled();
    state.update(move);
    expect(() => expired.id).toThrow();
    expect(state.live().right[0]).toBe(live);
    expect(state.get().right[0]).toBe(state.get().left[1]);
    expect(first.left.map((r) => r.id)).toEqual([1, 2, 2]);
    expect(state.get().right[0].id).toBe(3);
    expect(listener).toHaveBeenCalledTimes(1);
});

test("splice follows native argument arity, foreign receivers, coercion and sparse semantics", () => {
    const state = createState([0, 1, 2, 3]);
    const old = state.get();
    let method: typeof Array.prototype.splice;
    state.update((d) => {
        method = d.splice;
        expect(Reflect.apply(method, d, [])).toEqual([]);
        expect(Reflect.apply(d.splice, d, [1, undefined, 8])).toEqual([]);
        const other = [5, 6];
        expect(method.call(other, -1, 1)).toEqual([6]);
        expect(other).toEqual([5]);
        const arg = {
            valueOf: () => {
                d[0] = 10;
                return 2;
            },
        };
        expect(Reflect.apply(method, d, [arg, 1])).toEqual([1]);
        expect(d.splice(-1)).toEqual([3]);
    });
    expect(state.get()).toEqual([10, 8, 2]);
    expect(old).toEqual([0, 1, 2, 3]);
    const sparse = new Array<number>(6);
    sparse[4] = 9;
    state.set(sparse);
    state.update((d) => {
        const removed = d.splice(1, 4, 0);
        expect(removed.length).toBe(4);
        expect(Object.keys(removed)).toEqual(["3"]);
        expect(removed[3]).toBe(9);
    });
    expect(Object.keys(state.get())).toEqual(["1"]);
    expect(state.get().length).toBe(3);
});

test("uses a custom native species for the removed array and expires its draft rows", () => {
    class Removed extends Array {}
    const state = createState([{ n: 1 }, { n: 2 }]);
    const original = Object.getOwnPropertyDescriptor(Array, Symbol.species)!;
    let result: { n: number }[] = [];
    let same = false;
    state.update((d) => {
        const first = d[0];
        const splice = d.splice;
        try {
            Object.defineProperty(Array, Symbol.species, {
                configurable: true,
                value: Removed,
            });
            result = splice.call(d, 0, 1);
            same = result[0] === first;
        } finally {
            Object.defineProperty(Array, Symbol.species, original);
        }
    });
    expect(result).toBeInstanceOf(Removed);
    expect(same).toBe(true);
    expect(() => result[0].n).toThrow();
    expect(state.get()).toEqual([{ n: 2 }]);
});

// A removal reads and writes only own slots of a dense backing;
// an insertion can write past its length, where an inherited index is reached.
function withInheritedIndex(index: string, work: () => void) {
    const received: unknown[] = [];
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, index);
    Object.defineProperty(Object.prototype, index, {
        configurable: true,
        get: () => undefined,
        set: (value) => {
            received.push(value);
        },
    });
    try {
        work();
    } finally {
        if (previous) Object.defineProperty(Object.prototype, index, previous);
        else Reflect.deleteProperty(Object.prototype, index);
    }
    return received;
}

test("splice keeps rows away from inherited indices with and without insertion", () => {
    const state = createState({ rows: [{ n: 1 }, { n: 2 }, { n: 3 }] });
    let removed: { n: number }[] = [];
    const received = withInheritedIndex("2", () => {
        state.update((d) => {
            removed = d.rows.splice(0, 1);
            expect(removed[0].n).toBe(1);
        });
        // The removal above wrote only indices 0 and 1 and deleted 2. One
        // inserted item and no removal: the last row moves to index 2, which
        // the backing no longer owns.
        state.update((d) => {
            expect(d.rows.splice(1, 0, 5 as never)).toEqual([]);
        });
    });
    expect(received).toEqual([]);
    expect(state.get().rows).toEqual([{ n: 2 }, 5, { n: 3 }]);
    expect(() => removed[0].n).toThrow();
});

test("a removal splice never hands rows to a replaced array constructor", () => {
    const state = createState([{ n: 1 }, { n: 2 }]);
    const original = Object.getOwnPropertyDescriptor(
        Array.prototype,
        "constructor",
    )!;
    // Every slot the species constructor's result receives, as defined.
    const slots: unknown[] = [];
    class Spy extends Array {
        constructor(...args: unknown[]) {
            super(...(args as []));
            return new Proxy(this, {
                defineProperty(target, key, descriptor) {
                    if (key !== "length") slots.push(descriptor.value);
                    return Reflect.defineProperty(target, key, descriptor);
                },
            });
        }
    }
    state.update((d) => {
        try {
            Object.defineProperty(Array.prototype, "constructor", {
                configurable: true,
                writable: true,
                value: Spy,
            });
            d.splice(0, 1);
        } finally {
            Object.defineProperty(Array.prototype, "constructor", original);
        }
    });
    // The draft path fills the result with draft rows, which report an
    // ordinary prototype; a private row would report its own class.
    const prototypes = slots.map((row) => {
        try {
            return Object.getPrototypeOf(row);
        } catch {
            return "expired draft";
        }
    });
    expect(slots.length).toBe(1);
    expect(
        prototypes.every(
            (p) => p === "expired draft" || p === Object.prototype,
        ),
    ).toBe(true);
    expect(state.get()).toEqual([{ n: 2 }]);
});
