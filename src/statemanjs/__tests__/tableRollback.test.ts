import { createTable } from "../scalarTable";

// Contract: when the update callback throws, every cell value and the row
// order return to their state before the call, no table or cell listener
// runs, the caller receives the very same thrown value, and the table keeps
// working afterwards. Expected values come from the input data, not the table.

function inventory() {
    const table = createTable({
        id: [10, 20, 30, 40],
        name: ["a", "b", "c", "d"],
        qty: [1, 2, 3, 4],
    });
    const log: string[] = [];
    table.subscribe(() => log.push("table"));
    table.subscribeCell(0, "name", () => log.push("cell 0 name"));
    table.subscribeCell(2, "qty", () => log.push("cell 2 qty"));
    return { table, log };
}

function rows(table: ReturnType<typeof inventory>["table"]) {
    const result: [number, string, number][] = [];
    table.every(["id", "name", "qty"], (id, name, qty) => {
        result.push([id, name, qty]);
        return true;
    });
    return result;
}

const initialRows = [
    [10, "a", 1],
    [20, "b", 2],
    [30, "c", 3],
    [40, "d", 4],
];

function failWith(
    table: { update(edit: () => void): boolean },
    edit: () => void,
) {
    const failure = new Error("abort");
    let caught: unknown;
    try {
        table.update(() => {
            edit();
            throw failure;
        });
    } catch (error) {
        caught = error;
    }
    expect(caught).toBe(failure);
}

test("row writes are undone and nobody is notified", () => {
    const { table, log } = inventory();
    const first = table.at(0)!,
        third = table.at(2)!;
    failWith(table, () => {
        first.name = "A";
        third.qty = 30;
        // Reads inside the callback see the edits made so far.
        expect(first.name).toBe("A");
        expect(table.column("qty").at(2)).toBe(30);
        expect(table.snapshot(2)!.qty).toBe(30);
        expect(table.column("qty").sum()).toBe(37);
    });
    expect(rows(table)).toEqual(initialRows);
    expect(first.name).toBe("a");
    expect(third.qty).toBe(3);
    expect(table.column("qty").sum()).toBe(10);
    expect(log).toEqual([]);
});

test("column writes are undone, including several writes to one cell", () => {
    const { table, log } = inventory();
    const qty = table.column("qty");
    failWith(table, () => {
        qty.set(2, 7);
        qty.set(2, 8);
        qty.set(1, 9);
        qty.set(2, 3);
        qty.set(2, 11);
    });
    expect(qty.toArray()).toEqual([1, 2, 3, 4]);
    expect(table.at(2)!.qty).toBe(3);
    expect(log).toEqual([]);
});

test("a value written before a rejected write is undone", () => {
    const { table, log } = inventory();
    const qty = table.column("qty");
    const outside = (() => {
        try {
            table.update(() => {
                qty.set(0, 100);
                qty.set(4, 5);
            });
        } catch (error) {
            return error;
        }
    })();
    expect(outside).toBeInstanceOf(RangeError);
    const wrongType = (() => {
        try {
            table.update((t) => {
                t.at(1)!.name = "z";
                Reflect.set(t.at(3)!, "name", { text: "object" });
            });
        } catch (error) {
            return error;
        }
    })();
    expect(wrongType).toBeInstanceOf(TypeError);
    const wrongColumnType = (() => {
        try {
            table.update(() => {
                qty.set(3, 50);
                qty.set(0, (() => 1) as never);
            });
        } catch (error) {
            return error;
        }
    })();
    expect(wrongColumnType).toBeInstanceOf(TypeError);
    expect(rows(table)).toEqual(initialRows);
    expect(log).toEqual([]);
});

test("rotate is undone and rows and columns keep following their data", () => {
    const { table, log } = inventory();
    const held = table.at(0)!;
    const names = table.column("name");
    failWith(table, () => {
        table.rotate(1);
        expect(table.at(0)!.id).toBe(20);
        expect(names.at(0)).toBe("b");
        held.qty = 99;
    });
    expect(table.at(0)).toBe(held);
    expect(names.toArray()).toEqual(["a", "b", "c", "d"]);
    expect(names.at(-1)).toBe("d");
    expect(rows(table)).toEqual(initialRows);
    expect(log).toEqual([]);
});

test("reorder is undone, also when an order already existed", () => {
    const { table, log } = inventory();
    failWith(table, () => table.reorder([3, 2, 1, 0]));
    expect(rows(table)).toEqual(initialRows);
    expect(table.update(() => table.reorder([1, 0, 2, 3]))).toBe(true);
    expect(log).toEqual(["table"]);
    log.length = 0;
    const reordered = [
        initialRows[1],
        initialRows[0],
        initialRows[2],
        initialRows[3],
    ];
    expect(rows(table)).toEqual(reordered);
    failWith(table, () => {
        table.reorder([3, 2, 1, 0]);
        table.rotate(-1);
        table.reorder([1, 2, 3, 0]);
    });
    expect(rows(table)).toEqual(reordered);
    expect(table.column("id").toArray()).toEqual([20, 10, 30, 40]);
    expect(log).toEqual([]);
});

test("mixed writes and order changes are undone together", () => {
    const { table, log } = inventory();
    const second = table.at(1)!;
    const qty = table.column("qty");
    failWith(table, () => {
        second.name = "B";
        table.rotate(2);
        qty.set(0, 33);
        table.reorder([3, 0, 2, 1]);
        second.qty = 22;
        qty.set(1, 44);
        table.rotate(-3);
        table.at(0)!.name = "first";
    });
    expect(rows(table)).toEqual(initialRows);
    expect(second.name).toBe("b");
    expect(log).toEqual([]);
});

test("a throwing reorder input undoes earlier writes", () => {
    const { table, log } = inventory();
    const positions = {
        length: 4,
        0: 1,
        get 1(): number {
            throw new Error("position");
        },
    } as unknown as ArrayLike<number>;
    expect(() =>
        table.update(() => {
            table.column("name").set(0, "x");
            table.reorder(positions);
        }),
    ).toThrow("position");
    expect(rows(table)).toEqual(initialRows);
    expect(log).toEqual([]);
});

test("the table works normally after a failed update", () => {
    const { table, log } = inventory();
    const held = table.at(2)!;
    failWith(table, () => {
        table.rotate(1);
        held.qty = 0;
    });
    // The cell subscription for position 2 still follows its row.
    expect(
        table.update(() => {
            table.rotate(1);
            held.qty = 5;
        }),
    ).toBe(true);
    expect(log).toEqual(["table", "cell 2 qty"]);
    expect(table.at(1)).toBe(held);
    expect(held.qty).toBe(5);
    expect(table.column("qty").toArray()).toEqual([2, 5, 4, 1]);
    log.length = 0;
    expect(
        table.update(() => {
            table.at(3)!.name = "A";
        }),
    ).toBe(true);
    expect(log).toEqual(["table", "cell 0 name"]);
});

test("a successful update after a failure delivers each listener once, in order", () => {
    const table = createTable({ v: [1, 2] });
    const log: string[] = [];
    table.subscribeCell(1, "v", () => log.push("cell 1"));
    table.subscribe(() => log.push("table"));
    table.subscribeCell(0, "v", () => log.push("cell 0"));
    failWith(table, () => table.column("v").set(0, 9));
    table.update(() => {
        table.column("v").set(0, 3);
        table.column("v").set(1, 4);
        table.column("v").set(0, 5);
    });
    expect(log).toEqual(["cell 1", "table", "cell 0"]);
});

test("typed-array input columns are undone", () => {
    const bytes = new Uint8Array([1, 2, 3]);
    const floats = new Float64Array([0.5, 1.5, 2.5]);
    const table = createTable({ bytes, floats });
    let calls = 0;
    table.subscribe(() => calls++);
    failWith(table, () => {
        table.column("bytes").set(0, 300.5);
        table.at(1)!.floats = -1;
        table.column("floats").set(2, Number.NaN);
        table.rotate();
    });
    expect(table.column("bytes").toArray()).toEqual([1, 2, 3]);
    expect(table.column("floats").toArray()).toEqual([0.5, 1.5, 2.5]);
    expect(table.column("floats").sum()).toBe(4.5);
    expect(calls).toBe(0);
});

test("a rejected nested update undoes the outer update unless it is caught", () => {
    const { table, log } = inventory();
    const first = table.at(0)!;
    expect(() =>
        table.update(() => {
            first.qty = 5;
            table.update(() => {
                first.qty = 6;
            });
        }),
    ).toThrow("Nested writes");
    expect(first.qty).toBe(1);
    expect(log).toEqual([]);
    expect(
        table.update(() => {
            first.qty = 5;
            expect(() => table.update(() => {})).toThrow("Nested writes");
        }),
    ).toBe(true);
    expect(first.qty).toBe(5);
    expect(log).toEqual(["table"]);
});

test("any thrown value reaches the caller unchanged", () => {
    const { table, log } = inventory();
    for (const thrown of [undefined, "text", 0, Symbol("s"), { plain: true }]) {
        let caught: unknown = "not thrown";
        try {
            table.update(() => {
                table.column("qty").set(0, 9);
                throw thrown;
            });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBe(thrown);
    }
    expect(table.column("qty").at(0)).toBe(1);
    expect(log).toEqual([]);
});

test("many writes in one update are undone, and later updates still undo", () => {
    const size = 50;
    const values = Array.from({ length: size }, (_, i) => i);
    const table = createTable({ v: values, label: values.map(String) });
    const v = table.column("v");
    let calls = 0;
    table.subscribe(() => calls++);
    failWith(table, () => {
        for (let pass = 1; pass <= 3; pass++)
            for (let i = 0; i < size; i++) {
                v.set(i, i * 10 + pass);
                table.at(i)!.label = "x" + pass;
            }
        table.rotate(7);
    });
    expect(v.toArray()).toEqual(values);
    expect(table.column("label").toArray()).toEqual(values.map(String));
    expect(calls).toBe(0);
    expect(
        table.update(() => {
            for (let i = 0; i < size; i++) v.set(i, -i - 1);
        }),
    ).toBe(true);
    expect(calls).toBe(1);
    failWith(table, () => {
        v.set(0, 1000);
        v.set(1, 1001);
    });
    expect(v.at(0)).toBe(-1);
    expect(v.at(1)).toBe(-2);
    expect(calls).toBe(1);
});
