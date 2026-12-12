import { runInNewContext } from "node:vm";
import { createTable } from "../scalarTable";

test("the table owns scalar data and retains guarded row references across permutations", () => {
    const source = [
        { id: 1, name: "a" },
        { id: 2, name: "b" },
        { id: 3, name: "c" },
    ];
    const table = createTable(["id", "name"], source);
    const row = table.at(1)!;
    source[1].name = "external";
    expect({ ...row }).toEqual({ id: 2, name: "b" });
    expect(() => {
        row.name = "bad";
    }).toThrow();
    expect(() => Object.defineProperty(row, "id", { value: 4 })).toThrow();
    const common: string[] = [];
    const cell: string[] = [];
    table.subscribe(() => common.push(table.at(0)!.name));
    const stop = table.subscribeCell(1, "name", () => cell.push(row.name));
    table.update((t) => {
        t.rotate(-1);
        row.name = "B";
        row.id = 20;
    });
    expect(table.at(-1)).toBe(row);
    table.update((t) => t.reorder([2, 0, 1]));
    expect(table.at(0)).toBe(row);
    expect(cell).toEqual(["B"]);
    expect(common).toEqual(["c", "B"]);
    stop();
    table.update(() => {
        row.name = "again";
    });
    expect(cell).toEqual(["B"]);
    expect(table.at(1.9)).toBe(table.at(1));
    expect(table.at(Infinity)).toBeUndefined();
    expect(table.at(-4)).toBeUndefined();
});

test("field scans see synchronous edits, rotations and short-circuit with arbitrary field counts", () => {
    const t = createTable(
        ["x", "y", "z"],
        [
            { x: 1, y: "a", z: true },
            { x: 2, y: "b", z: false },
            { x: 3, y: "c", z: true },
        ],
    );
    const seen: (number | string | boolean)[][] = [];
    t.every(["x", "y", "z"], (x, y, z, i) => {
        seen.push([x, y, z, i]);
        if (!i)
            t.update(() => {
                t.rotate();
                t.at(1)!.y = "C";
            });
        return true;
    });
    expect(seen).toEqual([
        [1, "a", true, 0],
        [3, "C", true, 1],
        [1, "a", true, 2],
    ]);
    let calls = 0;
    expect(
        t.every(["x", "x"], (a, b) => {
            calls++;
            return a === b && a < 3;
        }),
    ).toBe(false);
    expect(calls).toBe(2);
    expect(t.every(["y"], (v, i) => typeof v === "string" && i >= 0)).toBe(
        true,
    );
    expect(() =>
        t.every(["x"], () => {
            throw new Error("stop");
        }),
    ).toThrow("stop");
});

test("validates order changes and undoes a throwing update", () => {
    const t = createTable(["n"], [{ n: 1 }, { n: 2 }]);
    const a = t.at(0)!;
    let calls = 0;
    t.subscribe(() => calls++);
    expect(() => t.rotate()).toThrow();
    expect(() => t.reorder([0, 1])).toThrow();
    expect(
        t.update(() => {
            a.n = 1;
            t.rotate(2);
            t.reorder([0, 1]);
        }),
    ).toBe(false);
    expect(() =>
        t.update(() => {
            a.n = 4;
            t.reorder([1, 1]);
        }),
    ).toThrow(RangeError);
    expect(t.at(0)).toBe(a);
    expect(a.n).toBe(1);
    expect(calls).toBe(0);
    expect(() =>
        t.update(() => {
            Reflect.set(a, "n", {});
        }),
    ).toThrow();
    expect(() =>
        t.update(() =>
            t.update(() => {
                a.n = 8;
            }),
        ),
    ).toThrow();
    expect(() => {
        a.n = 0;
    }).toThrow();
    expect(calls).toBe(0);
});

test("schema keys cannot collide with prototypes or subscription paths", () => {
    const source = [{ ["__proto__"]: 1, "a.b": 2, constructor: 3 }];
    const t = createTable(["__proto__", "a.b", "constructor"], source);
    const row = t.at(0)!;
    expect(Object.keys(row)).toEqual(["__proto__", "a.b", "constructor"]);
    let calls = 0;
    t.subscribeCell(0, "a.b", () => calls++);
    t.update(() => {
        row.__proto__ = 4;
        row.constructor = 5;
    });
    expect(calls).toBe(0);
    t.update(() => {
        row["a.b"] = 8;
    });
    expect(calls).toBe(1);
    expect(Object.entries(row)).toEqual([
        ["__proto__", 4],
        ["a.b", 8],
        ["constructor", 5],
    ]);
    expect(() => createTable(["x", "x"], [{ x: 1 }])).toThrow();
    expect(() => createTable(["x"], [{ x: 1, y: 2 }])).toThrow();
    const empty = createTable(["x"], [] as { x: number }[]);
    expect(empty.at(0)).toBeUndefined();
    expect(empty.every(["x"], () => false)).toBe(true);
});

test("two-field scans resume at the next logical index when callbacks reorder", () => {
    const t = createTable(
        ["id", "v"],
        [
            { id: 0, v: 5 },
            { id: 1, v: 6 },
            { id: 2, v: 7 },
            { id: 3, v: 8 },
        ],
    );
    const seen: number[] = [];
    t.every(["id", "v"], (id, v, i) => {
        seen.push(id);
        expect(v).toBe(id + 5);
        if (!i) t.update(() => t.rotate());
        if (i === 1) t.update(() => t.reorder([3, 2, 1, 0]));
        return true;
    });
    expect(seen).toEqual([0, 2, 2, 1]);
    const other = createTable(["x"], [{ x: 1 }, { x: 2 }, { x: 3 }]);
    const values: number[] = [];
    other.every(["x"], (x, i) => {
        values.push(x);
        if (!i)
            other.every(["x"], () => {
                other.update(() => other.rotate());
                return false;
            });
        return true;
    });
    expect(values).toEqual([1, 3, 1]);
});

test("a row accessor authenticates its receiver and addresses the current handle", () => {
    const t = createTable(["v"], [{ v: 1 }, { v: 2 }]);
    const first = t.at(0)!,
        second = t.at(1)!;
    const foreign = createTable(["v"], [{ v: 3 }]).at(0)!;
    const { get, set } = Object.getOwnPropertyDescriptor(first, "v")!;
    expect(get!.call(second)).toBe(2);
    for (const impostor of [{}, foreign, null, undefined]) {
        expect(() => get!.call(impostor)).toThrow(TypeError);
        expect(() => t.update(() => set!.call(impostor, 9))).toThrow(TypeError);
    }
    t.update(() => {
        set!.call(first, 4);
        second.v = 5;
    });
    expect(first.v).toBe(4);
    expect(second.v).toBe(5);
    expect(foreign.v).toBe(3);
});

test("reorder resolves positions against changes made while reading the permutation", () => {
    const table = createTable(["id"], [{ id: 0 }, { id: 1 }, { id: 2 }]);
    let calls = 0;
    table.subscribe(() => calls++);
    table.update((t) => {
        t.rotate();
        t.reorder({
            0: 2,
            get 1() {
                t.reorder([1, 0, 2]);
                t.rotate();
                return 0;
            },
            2: 1,
            length: 3,
        });
    });
    expect([0, 1, 2].map((i) => table.at(i)!.id)).toEqual([2, 1, 0]);
    expect(calls).toBe(1);
});

test("publication releases the write scope before listeners and async continuations", async () => {
    const table = createTable(["v"], [{ v: 0 }]);
    const row = table.at(0)!;
    const seen: number[] = [];
    table.subscribe(() => {
        seen.push(row.v);
        expect(() => {
            row.v++;
        }).toThrow();
        if (row.v === 1)
            table.update(() => {
                row.v = 2;
            });
    });
    let later!: Promise<void>;
    expect(
        table.update(() => {
            row.v = 1;
            later = Promise.resolve().then(() => {
                row.v = 3;
            });
        }),
    ).toBe(true);
    await expect(later).rejects.toThrow();
    expect(row.v).toBe(2);
    expect(seen).toEqual([1, 2]);
});

test("private column and iteration slots are independent of inherited numeric properties", () => {
    const rows = Array.from({ length: 8 }, (_, i) => ({
        a: i,
        b: i + 1,
        c: i + 2,
        d: i + 3,
    }));
    const original = Object.getOwnPropertyDescriptor(Array.prototype, "3");
    let correct: boolean;
    try {
        Object.defineProperty(Array.prototype, "3", {
            configurable: true,
            writable: false,
            value: -1,
        });
        const table = createTable(["a", "b", "c", "d"], rows);
        correct = table.every(
            ["a", "b", "c", "d"],
            (a, b, c, d, i) =>
                a === i && b === i + 1 && c === i + 2 && d === i + 3,
        );
        table.update((t) => {
            t.at(3)!.a = 77;
        });
        correct = correct && table.at(3)!.a === 77;
    } finally {
        if (original) Object.defineProperty(Array.prototype, "3", original);
        else Reflect.deleteProperty(Array.prototype, "3");
    }
    expect(correct).toBe(true);
});

test("column input owns indexed values and uses the same row identities and cell subscriptions", () => {
    const names = ["a", "b"];
    const raw = new Float64Array([99, 1.25, 2.5, 99]);
    const values = raw.subarray(1, 3);
    const columns = { name: names, value: values };
    const t = createTable(columns);
    const a = t.at(0)!;
    names[0] = "changed";
    values[0] = 30;
    let calls = 0;
    t.subscribeCell(0, "value", () => calls++);
    t.update(() => {
        t.rotate();
        a.value = 4.5;
    });
    expect(t.at(-1)).toBe(a);
    expect(t.at(0)!.value).toBe(2.5);
    expect({ ...a }).toEqual({ name: "a", value: 4.5 });
    expect(values[0]).toBe(30);
    expect(calls).toBe(1);
    expect(() => {
        a.value = 7;
    }).toThrow();
    expect(
        t.every(["name", "value"], (n, v, i) =>
            i ? n === "a" && v === 4.5 : n === "b" && v === 2.5,
        ),
    ).toBe(true);
});

test("column import reads each own named source once and validates shapes and scalar values", () => {
    const reads: string[] = [];
    const prototype = { outside: [false] };
    const columns = Object.create(prototype, {
        ["__proto__"]: {
            get() {
                reads.push("name");
                return [1, 2];
            },
        },
        value: {
            get() {
                reads.push("value");
                return [undefined, Symbol.for("v")];
            },
        },
    });
    const t = createTable(columns);
    expect(reads).toEqual(["name", "value"]);
    expect(Object.keys(t.at(0)!)).toEqual(["__proto__", "value"]);
    expect(Object.entries(t.at(1)!)).toEqual([
        ["__proto__", 2],
        ["value", Symbol.for("v")],
    ]);
    expect(createTable({ x: new Uint16Array(0), y: [] }).length).toBe(0);
    expect(() => createTable({})).toThrow();
    expect(() => createTable({ x: [1], y: [] })).toThrow(RangeError);
    expect(() => createTable({ x: [{}] } as never)).toThrow(TypeError);
    expect(() => createTable({ [Symbol()]: [1] } as never)).toThrow(TypeError);
    expect(() => createTable({ x: { length: 1, 0: 4 } } as never)).toThrow(
        TypeError,
    );
});

test("typed column input validates its native view and accepts another realm", () => {
    const other = runInNewContext("new Int16Array([3,4])");
    Object.defineProperties(other, {
        length: { value: 5 },
        [Symbol.toStringTag]: {
            get() {
                throw new Error(
                    "The input cannot supply its own element format",
                );
            },
        },
    });
    const t = createTable({ other });
    expect(t.length).toBe(2);
    expect(t.at(-1)!.other).toBe(4);
    const bytes = new Uint8Array([1]);
    const copied = createTable({ score: bytes });
    copied.update((t) => {
        t.at(0)!.score = 300.5;
    });
    expect(copied.at(0)!.score).toBe(300.5);
    expect(bytes[0]).toBe(1);
    const detached = new Uint8Array(1);
    detached.buffer.transfer();
    expect(() => createTable({ v: detached })).toThrow(TypeError);
    const view = Object.assign(new DataView(new ArrayBuffer(1)), {
        length: 1,
        0: 42,
    });
    expect(() => createTable({ v: view } as never)).toThrow(TypeError);
});

test("wide nested scans preserve callback arguments and the next logical position", () => {
    const table = createTable({
        a: [0, 10, 20],
        b: [1, 11, 21],
        c: [2, 12, 22],
        d: [3, 13, 23],
        e: [4, 14, 24],
    });
    const fields = ["a", "b", "c", "d"] as const;
    const visits: number[][] = [];
    expect(
        table.every(fields, (...values) => {
            visits.push(values);
            if (!values[4]) {
                expect(
                    table.every(fields, (...inner) => {
                        expect(inner).toEqual([0, 1, 2, 3, 0]);
                        return false;
                    }),
                ).toBe(false);
                expect(() =>
                    table.every(["e", "d", "c", "b", "a"], () => {
                        throw new Error("inner");
                    }),
                ).toThrow("inner");
                table.update((t) => t.rotate());
            }
            return true;
        }),
    ).toBe(true);
    expect(visits).toEqual([
        [0, 1, 2, 3, 0],
        [20, 21, 22, 23, 1],
        [0, 1, 2, 3, 2],
    ]);
});

test("bound columns use live logical positions and publish the same cell as held rows", () => {
    const t = createTable({ id: [10, 20, 30], name: ["a", "b", "c"] });
    const name = t.column("name");
    const { at, set } = name;
    const held = t.at(1)!;
    const delivered: string[] = [];
    t.subscribeCell(1, "name", () => delivered.push(held.name));
    expect(t.column("name")).toBe(name);
    expect(Object.isFrozen(name)).toBe(true);
    expect(name.length).toBe(3);
    expect(() => set(1, "denied")).toThrow();
    expect(t.update(() => set(1, "b"))).toBe(false);
    t.update(() => {
        t.rotate();
        set(0, "B");
        t.reorder([2, 0, 1]);
        set(1, "updated");
    });
    expect(held.name).toBe("updated");
    expect(delivered).toEqual(["updated"]);
    expect([at(0), at(1), at(2)]).toEqual(["a", "updated", "c"]);
    expect(() =>
        t.update(() => {
            set(-2, "committed");
            set(3, "outside");
        }),
    ).toThrow(RangeError);
    expect(delivered).toEqual(["updated"]);
    expect(held.name).toBe("updated");
    expect(() => t.update(() => set(0, {} as never))).toThrow(TypeError);
    expect(at(-1.5)).toBe("c");
    expect(at(NaN)).toBe("a");
    expect(at(Infinity)).toBeUndefined();
    expect(at(-4)).toBeUndefined();
    expect(() => t.column("missing" as never)).toThrow();
    expect(createTable({ x: [] }).column("x").at(0)).toBeUndefined();
});

test("a column converts an index once and reads the resulting order", () => {
    const t = createTable({ ["__proto__"]: [1, 2, 3] });
    const c = t.column("__proto__");
    let calls = 0;
    const index = {
        valueOf() {
            calls++;
            t.rotate();
            return 0;
        },
    } as unknown as number;
    t.update(() => c.set(index, 8));
    expect(calls).toBe(1);
    expect(c.at(0)).toBe(8);
    expect(t.at(0)!.__proto__).toBe(8);
    expect(() => c.set(index, 9)).toThrow();
    expect(calls).toBe(1);
});

test("a throwing sole listener is removed after reentrant table updates", () => {
    const t = createTable({ value: [0] });
    const value = t.column("value");
    const seen: number[] = [];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
        t.subscribe(() => {
            const n = value.at(0)!;
            seen.push(n);
            if (n === 1) t.update(() => value.set(0, 2));
            else throw new Error("remove listener");
        });
        t.update(() => value.set(0, 1));
        t.update(() => value.set(0, 3));
        expect(seen).toEqual([1, 2]);
        expect(warn).toHaveBeenCalledTimes(1);
    } finally {
        warn.mockRestore();
    }
});

test("permutation validation rejects invalid positions before reading the next entry", () => {
    const t = createTable({ id: [1, 2, 3] });
    for (const position of [-1, 3, 0.5, NaN, Infinity, "0", BigInt(0)]) {
        const positions = {
            length: 3,
            0: 0,
            1: position,
            get 2(): number {
                throw new Error("read past the invalid position");
            },
        };
        expect(() =>
            t.update(() => t.reorder(positions as ArrayLike<number>)),
        ).toThrow(RangeError);
    }
    expect(t.update(() => t.reorder([-0, 1, 2]))).toBe(false);
    expect(t.at(0)!.id).toBe(1);
});

test("a retained column resolves the order after coercing each index", () => {
    const t = createTable({ value: [10, 20, 30, 40] });
    const { at } = t.column("value");
    let conversions = 0;
    function readAfter(change: () => void) {
        return at({
            valueOf() {
                conversions++;
                t.update(change);
                return -1.7;
            },
        } as unknown as number);
    }
    expect(readAfter(() => t.rotate(1))).toBe(10);
    expect(readAfter(() => t.reorder([2, 0, 3, 1]))).toBe(30);
    expect(readAfter(() => t.rotate(2))).toBe(20);
    expect(readAfter(() => t.rotate(-2))).toBe(30);
    expect(conversions).toBe(4);
    expect(at(NaN)).toBe(40);
    expect(at(0xffffffff)).toBeUndefined();
});

test("projections resolve requested fields once in order before visiting live rows", () => {
    const t = createTable({ a: [1, 2, 3], b: [10, 20, 30] });
    for (const width of [
        ...Array.from({ length: 17 }, (_, i) => i + 1),
        24,
        32,
        65,
        80,
        96,
        97,
    ]) {
        const keys: ["a" | "b", ...("a" | "b")[]] = ["a"];
        const requested: number[] = [];
        for (let j = 0; j < width; j++)
            Object.defineProperty(keys, j, {
                configurable: true,
                get() {
                    requested.push(j);
                    if (j === 0) t.update((x) => x.rotate());
                    return j % 2 ? "b" : "a";
                },
            });
        const values: number[][] = [];
        expect(
            t.every(keys, (...args) => {
                values.push(args);
                if (args[width] === 0) {
                    Object.defineProperty(keys, 0, { value: "b" });
                    t.update((x) => x.rotate(-1));
                }
                return true;
            }),
        ).toBe(true);
        expect(requested).toEqual(Array.from({ length: width }, (_, i) => i));
        expect(values).toEqual(
            [2, 2, 3].map((value, i) => [
                ...Array.from({ length: width }, (_, j) =>
                    j % 2 ? value * 10 : value,
                ),
                i,
            ]),
        );
    }
    const empty = createTable({ a: [] as number[] });
    for (const width of [4, 8, 9, 16, 17, 32, 33, 64, 65, 96, 97]) {
        const names = [...Array(width - 1).fill("a"), "missing"];
        expect(() => empty.every(names as never, () => true)).toThrow(
            "Unknown table field",
        );
    }
});

test("bound column writes reject out-of-range indices in every order", () => {
    const table = createTable({ id: [1, 2, 3] });
    const { set, at } = table.column("id");
    const listener = vi.fn();
    table.subscribe(listener);
    for (const move of [
        () => {},
        () => table.rotate(1),
        () => table.reorder([2, 0, 1]),
        () => table.reorder([1, 0, 2]),
        () => table.rotate(1),
    ]) {
        table.update(move);
        listener.mockClear();
        const expected = [at(0), at(1), at(2)];
        for (const index of [3, 4.9, 0xffffffff, Infinity, -4]) {
            expect(() => table.update(() => set(index, 99))).toThrow(
                RangeError,
            );
        }
        expect([at(0), at(1), at(2)]).toEqual(expected);
        expect(at(3)).toBeUndefined();
        expect(listener).toHaveBeenCalledTimes(0);
    }
});

test("each projected value keeps its ordinal and the next row follows a reentrant rotation", () => {
    const names = Array.from({ length: 131 }, (_, i) => "column" + i);
    const columns: Record<string, number[]> = {};
    names.forEach((name, field) => {
        columns[name] = [field, field + 100, field + 200];
    });
    const table = createTable(columns);
    for (let width = 4; width <= 130; width++) {
        const fields: [string, ...string[]] = [names[0]];
        for (let i = 1; i < width; i++)
            fields.push(names[(i * 17) % names.length]);
        let calls = 0;
        const expectedRows = [0, 2, 0];
        expect(
            table.every(fields, (...values) => {
                expect(values).toEqual([
                    ...fields.map(
                        (field) => columns[field][expectedRows[calls]],
                    ),
                    calls,
                ]);
                if (calls++ === 0) table.update((t) => t.rotate(1));
                return true;
            }),
        ).toBe(true);
        expect(calls).toBe(3);
        table.update((t) => t.rotate(-1));
    }
});

test("wide callbacks keep their receiver, argument count and exception identity after row zero", () => {
    const table = createTable({ id: [1, 2, 3] });
    const failure = new Error("stop on row two");
    for (const width of [65, 79, 80, 81, 95, 96, 97, 129]) {
        const keys: ["id", ..."id"[]] = [
            "id",
            ...Array<"id">(width - 1).fill("id"),
        ];
        let calls = 0;
        const predicate = new Proxy(() => true, {
            get() {
                throw new Error("unexpected callback property access");
            },
            apply(_target, receiver, values) {
                expect(receiver).toBeUndefined();
                expect(values).toHaveLength(width + 1);
                expect(values[width]).toBe(calls);
                if (++calls === 2) throw failure;
                return true;
            },
        });
        let thrown: unknown;
        try {
            table.every(keys, predicate);
        } catch (error) {
            thrown = error;
        }
        expect(thrown).toBe(failure);
        expect(calls).toBe(2);
    }
});

test("publisher transitions preserve registration order and nested updates", () => {
    const t = createTable({ x: new Int32Array(2) });
    const cell = t.column("x");
    const events: string[] = [];
    const stopRoot = t.subscribe(() => events.push("root"));
    const stopCell = t.subscribeCell(1, "x", () => {
        events.push("cell");
        stopRoot();
    });
    const stopLast = t.subscribe(() => events.push("last"));
    t.update(() => cell.set(0, 1));
    t.update(() => cell.set(1, 2));
    stopCell();
    t.update(() => cell.set(0, 3));
    stopLast();
    t.update(() => cell.set(1, 4));
    const stopAgain = t.subscribe(() => {
        events.push("again " + cell.at(0));
        if (cell.at(0) === 5) t.update(() => cell.set(0, 6));
    });
    expect(t.update(() => cell.set(0, 5))).toBe(true);
    stopAgain();
    expect(events).toEqual([
        "root",
        "last",
        "root",
        "cell",
        "last",
        "last",
        "again 5",
        "again 6",
    ]);
});

test("cell registrations are independent and nested delivery sees current subscribers", () => {
    const table = createTable({ x: new Int32Array(2) });
    const row = table.at(0)!;
    const seen: string[] = [];
    const same = () => seen.push("cell " + row.x);
    let removeFirst = () => {};
    const stopRoot = table.subscribe(() => {
        seen.push("root " + row.x);
        if (row.x === 1) {
            removeFirst();
            table.subscribeCell(0, "x", () => seen.push("new " + row.x));
            table.update(() => {
                row.x = 2;
            });
        }
    });
    removeFirst = table.subscribeCell(0, "x", same);
    const removeSecond = table.subscribeCell(0, "x", same);
    table.update(() => {
        row.x = 1;
    });
    expect(seen).toEqual(["root 1", "root 2", "cell 2", "new 2", "cell 2"]);
    stopRoot();
    removeFirst();
    removeSecond();
    table.update(() => {
        row.x = 3;
    });
    expect(seen.at(-1)).toBe("new 3");
});

test("a cell listener added during an edit sees the pending delivery", () => {
    const table = createTable({ x: new Int32Array(2) });
    const events: string[] = [];
    table.update((t) => {
        t.at(1)!.x = 1;
        t.subscribeCell(1, "x", () => events.push("original"));
    });
    table.update((t) => {
        t.at(1)!.x = 2;
        t.subscribeCell(1, "x", () => events.push("late"));
        t.subscribeCell(0, "x", () => events.push("unrelated"));
    });
    expect(events).toEqual(["original", "original", "late"]);
});

test("table listeners receive the public table and no private registration receiver", () => {
    const table = createTable({ x: [0] });
    const calls: unknown[][] = [];
    function record(this: unknown, value: typeof table) {
        calls.push([this, value]);
    }
    table.subscribe(record);
    table.update((t) => t.at(0)!.x++);
    const stop = table.subscribeCell(0, "x", record);
    table.update((t) => t.at(0)!.x++);
    stop();
    table.update((t) => t.at(0)!.x++);
    expect(calls).toEqual(Array(4).fill([undefined, table]));
});

test("column copies own their values and capture the current permutation inside an edit", () => {
    const token = Symbol("cell");
    const values = [undefined, -0, NaN, BigInt(4), token, null];
    const table = createTable({ value: values });
    const column = table.column("value");
    const capture = column.toArray;
    const original = capture();
    const notify = vi.fn();
    table.subscribe(notify);
    let during: typeof values = [];
    table.update((t) => {
        t.reorder([5, 2, 1, 4, 0, 3]);
        t.rotate(2);
        column.set(0, BigInt(8));
        during = capture();
        column.set(0, null);
    });
    expect(original).toEqual(values);
    expect(during).toEqual([BigInt(8), token, undefined, BigInt(4), null, NaN]);
    during.reverse();
    during[0] = token;
    expect(capture()).toEqual([null, token, undefined, BigInt(4), null, NaN]);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(Object.getPrototypeOf(original)).toBe(Array.prototype);
    expect(
        createTable({ n: [] as number[] })
            .column("n")
            .toArray(),
    ).toEqual([]);
});

test("column copies keep the permutation when a rotation returns to zero", () => {
    const table = createTable({ value: [10, 20, 30, 40] });
    const values = table.column("value");
    table.update((rows) => rows.reorder([2, 0, 3, 1]));
    const reordered = values.toArray();

    table.update((rows) => rows.rotate(1));
    expect(values.toArray()).toEqual([10, 40, 20, 30]);
    table.update((rows) => {
        rows.rotate(-1);
        values.set(0, 99);
    });

    expect(reordered).toEqual([30, 10, 40, 20]);
    expect(values.toArray()).toEqual([99, 10, 40, 20]);
});

test("copying a column defines its own indexes before exposing an ordinary array", () => {
    const column = createTable({ values: [10, 20, 30] }).column("values");
    const previous = Object.getOwnPropertyDescriptor(Array.prototype, "2");
    let writes = 0;
    let result: number[];
    try {
        Object.defineProperty(Array.prototype, "2", {
            configurable: true,
            set() {
                writes++;
            },
        });
        result = column.toArray();
    } finally {
        if (previous) Object.defineProperty(Array.prototype, "2", previous);
        else Reflect.deleteProperty(Array.prototype, "2");
    }
    expect(writes).toBe(0);
    expect(result).toEqual([10, 20, 30]);
});

test("a mixed edit delivers each physical cell once across a rotation", () => {
    const table = createTable({ x: [1, 2, 3], y: [4, 5, 6] });
    const first = table.at(0)!;
    const events: string[] = [];
    table.subscribeCell(0, "x", () => events.push("first x"));
    table.subscribe(() => events.push("root"));
    table.subscribeCell(2, "x", () => events.push("last x"));
    table.subscribeCell(0, "y", () => events.push("first y"));
    table.update((t) => {
        t.at(2)!.x++;
        first.y++;
        t.rotate();
        t.at(1)!.x++;
    });
    expect(events).toEqual(["root", "last x", "first y"]);
    expect(table.at(2)).toBe(first);
    events.length = 0;
    table.update(() => {
        first.x++;
        first.x++;
    });
    expect(events).toEqual(["first x", "root"]);
});

test("row index coercion runs once and reads from the resulting order", () => {
    const table = createTable({ value: [2, 4, 6] });
    const second = table.at(1);
    let conversions = 0;
    const index = {
        valueOf() {
            conversions++;
            table.update((view) => view.rotate());
            return 0.5;
        },
    };
    expect(table.at(index as unknown as number)).toBe(second);
    expect(conversions).toBe(1);
    expect(table.at(-0)).toBe(second);
    expect(table.at(Infinity)).toBeUndefined();
});

test("a frozen scalar snapshot captures edits at its call and survives later moves", () => {
    const table = createTable({ id: [1, 2, 3], qty: [4, 5, 6] });
    const live = table.at(0)!;
    const before = table.snapshot(0)!;
    const during = (() => {
        let captured: typeof before | undefined;
        table.update((t) => {
            t.rotate();
            live.qty++;
            captured = t.snapshot(-1);
            live.qty++;
        });
        return captured!;
    })();
    let conversions = 0;
    const index = {
        valueOf() {
            conversions++;
            table.update((t) => t.reorder([2, 0, 1]));
            return 0.5;
        },
    };
    expect(table.snapshot(index as unknown as number)).toEqual({
        id: 1,
        qty: 6,
    });
    expect(conversions).toBe(1);
    expect(before.qty).toBe(4);
    expect(during.qty).toBe(5);
    expect(() => Object.defineProperty(before, "qty", { value: 42 })).toThrow(
        TypeError,
    );
    expect(table.snapshot(Infinity)).toBeUndefined();
    expect(table.snapshot(-4)).toBeUndefined();
    expect(createTable({ id: [] }).snapshot(0)).toBeUndefined();
});

test("snapshot fields are own frozen data, including names inherited by ordinary objects", () => {
    const token = Symbol();
    const table = createTable({
        ["__proto__"]: [token],
        constructor: [undefined],
        "7": [true],
    });
    const row = table.snapshot(0)!;
    expect(Reflect.ownKeys(row)).toEqual(["7", "__proto__", "constructor"]);
    expect(Object.getOwnPropertyDescriptor(row, "__proto__")).toEqual({
        value: token,
        writable: false,
        configurable: false,
        enumerable: true,
    });
    expect(row.constructor).toBeUndefined();
    expect("toString" in row).toBe(false);
    expect(Object.isFrozen(row)).toBe(true);
    const proto = Object.getPrototypeOf(row);
    if (proto !== null) {
        expect(Reflect.ownKeys(proto)).toEqual([]);
        expect(Object.getPrototypeOf(proto)).toBeNull();
        expect(Object.isFrozen(proto)).toBe(true);
    }
});

test("column sums follow the current logical order and observe unpublished edits", () => {
    const table = createTable({ value: [1e16, -1e16, 1] });
    const column = table.column("value");
    expect(column.sum()).toBe(1);
    table.update((t) => {
        t.rotate();
        expect(column.sum()).toBe(0);
        t.reorder([0, 2, 1]);
        expect(column.sum()).toBe(1);
        t.reorder([0, 2, 1]);
        expect(column.sum()).toBe(0);
        t.rotate(-1);
        column.set(2, 3);
        expect(column.sum()).toBe(3);
    });
    expect(column.sum()).toBe(3);
    expect(() => column.set(0, 7)).toThrow();
    expect(
        createTable({ value: [] as number[] })
            .column("value")
            .sum(),
    ).toBe(0);
});

test("column sums use number addition and validate every scalar even after NaN", () => {
    const table = createTable({ value: [Infinity, -Infinity, 1] });
    const values = table.column("value");
    expect(values.sum()).toBeNaN();
    table.update(() => values.set(2, "1" as unknown as number));
    expect(() => values.sum()).toThrow(TypeError);
    table.update(() => values.set(2, 1));
    expect(values.sum()).toBeNaN();
});
