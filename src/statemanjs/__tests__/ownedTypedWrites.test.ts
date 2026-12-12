/** @jest-environment node */
import { createState } from "../index";

test("typed writes match native conversion, bytes and change detection in overlapping views", () => {
    const types = [
        Int8Array,
        Uint8Array,
        Uint8ClampedArray,
        Int16Array,
        Uint16Array,
        Int32Array,
        Uint32Array,
        Float32Array,
        Float64Array,
        BigInt64Array,
        BigUint64Array,
        ...(typeof Float16Array === "function" ? [Float16Array] : []),
    ];
    for (const ctor of types) {
        const input = new ctor(new ArrayBuffer(3 * ctor.BYTES_PER_ELEMENT));
        const oracle = new ctor(3);
        const state = createState({
            values: input,
            bytes: new Uint8Array(input.buffer),
        });
        const old = state.get();
        const big = typeof input[0] === "bigint";
        const values = big
            ? [
                  BigInt(1),
                  -BigInt(1),
                  (BigInt(1) << BigInt(65)) + BigInt(9),
                  BigInt(0),
              ]
            : [-0, 3.5, 4.5, -257, 259, 1 / 3, Infinity, NaN, 0];
        for (const value of values) {
            const previous = oracle[1];
            Reflect.set(oracle, 1, value);
            const changed = state.update((d) => {
                Reflect.set(d.values, 1, value);
            });
            expect(changed).toBe(!Object.is(previous, oracle[1]));
            expect(state.get("values", 1)).toBe(oracle[1]);
            expect(Array.from(state.get().bytes)).toEqual(
                Array.from(new Uint8Array(oracle.buffer)),
            );
        }
        expect(() =>
            state.update((d) => {
                Reflect.set(d.values, 1, big ? 2 : BigInt(2));
            }),
        ).toThrow(TypeError);
        expect(Array.from(old.bytes).every((b) => b === 0)).toBe(true);
        expect(
            Array.from(new Uint8Array(input.buffer)).every((b) => b === 0),
        ).toBe(true);
    }
});

test("one store cannot overwrite another store's pending encoded value", () => {
    const a = createState(new Uint8ClampedArray(new ArrayBuffer(2)));
    const b = createState(new Uint8ClampedArray(new ArrayBuffer(2)));
    expect(
        a.update((d) => {
            d[1] = 7.5;
            b.update((other) => {
                other[1] = 13.5;
            });
            expect(a.get(1)).toBe(0);
        }),
    ).toBe(true);
    expect(a.get(1)).toBe(8);
    expect(b.get(1)).toBe(14);
    expect(() =>
        a.update((d) => {
            d[1] = 18.5;
            b.update((other) => {
                other[1] = 22.5;
            });
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(a.get(1)).toBe(8);
    expect(b.get(1)).toBe(22);
});

test("DataView publications distinguish every byte and suppress restored words and tails", () => {
    for (const length of [1, 2, 3, 4, 5, 7, 8, 9, 15, 16, 17]) {
        const storage = new ArrayBuffer(length);
        const src = new Uint8Array(storage);
        src.fill(0xff);
        const state = createState({ view: new DataView(storage), bytes: src });
        const first = state.get();
        let calls = 0;
        state.subscribe(() => calls++);
        for (let i = 0; i < length; i++) {
            expect(
                state.update((d) => {
                    d.view.setUint8(i, 0);
                    d.view.setUint8(i, 0xff);
                }),
            ).toBe(false);
            expect(
                state.update((d) => {
                    d.view.setUint8(i, i);
                }),
            ).toBe(true);
        }
        expect(Array.from(state.get().bytes)).toEqual(
            Array.from({ length }, (_, i) => i),
        );
        expect(Array.from(first.bytes)).toEqual(Array(length).fill(0xff));
        expect(calls).toBe(length);
    }
});

test("addressed byte reads and notifications preserve overlapping views and held iterator generations", () => {
    const buffer = new ArrayBuffer(16);
    const floats = new Float64Array(buffer, 8, 1);
    floats[0] = 4;
    const store = createState({ floats, view: new DataView(buffer, 8, 8) });
    expect(store.get("floats", "length")).toBe(1);
    expect(store.get("floats", "byteLength")).toBe(8);
    expect(store.get("view", "byteOffset")).toBe(8);
    expect(store.get("view", "byteLength")).toBe(8);
    expect(store.get("floats", 1)).toBeUndefined();
    const seen: number[] = [];
    store.at("floats", 0).subscribe((v) => seen.push(v!));
    store.update((d) => {
        d.floats[0] = 5;
    });
    const iter = store.live().floats.values();
    const old = store.get("floats")!;
    expect(store.get("floats", 0)).toBe(5);
    expect(() =>
        store.update((d) => {
            d.floats[0] = 9;
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    store.update((d) => {
        d.floats[0] = 8;
    });
    expect(seen).toEqual([5, 8]);
    expect(iter.next().value).toBe(5);
    expect(old[0]).toBe(5);
    expect(store.get("floats", 0)).toBe(8);
    expect(floats[0]).toBe(4);
});

test("held root byte histories preserve aliases across skipped updates and an active live iterator", () => {
    const buffer = new ArrayBuffer(16);
    const store = createState({
        buffer,
        words: new Uint32Array(buffer, 4, 2),
        bytes: new Uint8Array(buffer),
    });
    const first = store.get();
    expect(first.buffer).toBe(first.words.buffer);
    for (const n of [33, 55, 77]) {
        store.update((d) => {
            d.words[0] = n;
        });
        expect(store.get("words", 0)).toBe(n);
    }
    const mid = store.get();
    const iter = store.live().words.values();
    expect(() =>
        store.update((d) => {
            d.words[0] = 90;
            throw Error("cancel");
        }),
    ).toThrow("cancel");
    expect(store.get()).toBe(mid);
    store.update((d) => {
        d.words[0] = 99;
    });
    expect(iter.next().value).toBe(77);
    const last = store.get();
    expect(last.buffer).toBe(last.bytes.buffer);
    expect(last.buffer).toBe(last.words.buffer);
    expect(first.words[0]).toBe(0);
    expect(mid.words[0]).toBe(77);
    expect(last.words[0]).toBe(99);
    expect(Array.from(first.bytes)).toEqual(Array(16).fill(0));
    const copy = createState(mid).get();
    expect(copy.words[0]).toBe(77);
    expect(copy.words.buffer).toBe(copy.buffer);
});

test("DataView fields preserve exact bytes, coercions, overlapping history and aborted edits", () => {
    const buffer = new ArrayBuffer(24);
    const store = createState({
        view: new DataView(buffer, 3, 17),
        bytes: new Uint8Array(buffer),
    });
    const reference = new DataView(new ArrayBuffer(24), 3, 17);
    const before = store.get();
    const seen: number[] = [];
    store.at("bytes", 3).subscribe((n) => seen.push(n!));
    for (const little of [true, false]) {
        const steps = [
            (v: DataView) =>
                v.setBigUint64(0, BigInt("0x0102030405060708"), little),
            (v: DataView) => v.setFloat32(4, -0, little),
            (v: DataView) => v.setFloat64(8, NaN, little),
            (v: DataView) => v.setInt16(15, -124, little),
            (v: DataView) => v.setUint8(0, 777),
        ];
        for (const write of steps) {
            write(reference);
            store.update((d) => write(d.view));
            expect(Array.from(store.get().bytes)).toEqual(
                Array.from(new Uint8Array(reference.buffer)),
            );
            expect(store.update((d) => write(d.view))).toBe(false);
        }
    }
    const last = store.get();
    const iterator = store.live().bytes.values();
    let coercions = 0;
    store.update((d) =>
        d.view.setUint8(
            {
                valueOf: () => {
                    coercions++;
                    return 0;
                },
            } as unknown as number,
            42,
        ),
    );
    expect(coercions).toBe(1);
    expect([...iterator]).toEqual(Array.from(last.bytes));
    expect(store.get("bytes", 3)).toBe(42);
    const count = seen.length;
    expect(() =>
        store.update((d) => {
            d.view.setUint16(0, 0);
            d.view.setUint16(16, 123);
        }),
    ).toThrow(RangeError);
    expect(() =>
        store.update((d) => d.view.setBigUint64(0, 1 as unknown as bigint)),
    ).toThrow(TypeError);
    expect(store.get("bytes", 3)).toBe(42);
    expect(seen).toHaveLength(count);
    expect(Array.from(before.bytes)).toEqual(Array(24).fill(0));
});

test("live DataView getters bind a generation during offset coercion and resolve a new one on the next call", () => {
    const buffer = new ArrayBuffer(16);
    const store = createState({
        view: new DataView(buffer, 2, 8),
        bytes: new Uint8Array(buffer),
    });
    const view = store.live().view;
    const read = view.getUint8;
    const write = (n: number) => store.update((d) => d.view.setUint8(0, n));
    write(3);
    const old = store.get();
    expect(view.byteLength).toBe(8);
    expect(view.byteOffset).toBe(2);
    expect(view.buffer).toBe(store.live().bytes.buffer);
    let next: (() => IteratorResult<number>) | undefined;
    const offset = {
        valueOf() {
            const iter = store.live().bytes.values();
            iter.next();
            iter.next();
            next = () => iter.next();
            write(17);
            return 0;
        },
    };
    expect(read(offset as unknown as number)).toBe(3);
    expect(read(0)).toBe(17);
    expect(next!().value).toBe(3);
    expect(() =>
        read({
            valueOf: () => {
                write(21);
                throw Error("offset");
            },
        } as unknown as number),
    ).toThrow("offset");
    expect(read(0)).toBe(21);
    expect(() => read(8)).toThrow(RangeError);
    expect(old.view.getUint8(0)).toBe(3);
    expect(() => Reflect.get(view, "setUint8")(0, 6)).toThrow();
});
