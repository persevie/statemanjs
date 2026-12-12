"use strict";
const assert = require("node:assert/strict");
const { createState, createComputedState } = require("../packages/statemanjs");
const { createTable } = require("../packages/statemanjs/table.js");

async function measureOperations() {
    const results = [];
    // Each batch returns a numeric checksum. Check it after stopping the clock.
    function record(label, run, expected, count = 128) {
        const samples = [];
        for (let round = 0; round < 7; round++) {
            const start = performance.now();
            let sum = 0;
            for (let i = 1; i <= count; i++) sum += run(i);
            samples.push(performance.now() - start);
            assert.equal(sum, expected * count, label);
        }
        results.push({ label, count, samples });
    }
    for (const size of [32, 1024]) {
        const rows = Array.from({ length: size }, (_, i) => ({ n: i }));
        const store = createState({ rows });
        const cell = store.at("rows", 0, "n");
        const second = store.at("rows", 1, "n");
        const expectedSum = (size * (size - 1)) / 2;
        const live = store.live();
        const scan = (arr) => arr.reduce((s, r) => s + r.n, 0);
        const op = (label, fn, expected = 1) =>
            record(size + " rows · " + label, fn, expected);
        op(
            "createState → get(path)",
            () => createState({ rows }).get("rows", "length"),
            size,
        );
        op("get() · repeated snapshot", () => store.get().rows.length, size);
        op("get(path)", () => store.get("rows", size - 1, "n"), size - 1);
        op(
            "live() · read one field",
            () => store.live().rows[size - 1].n,
            size - 1,
        );
        op("get() · sum by loop", () => scan(store.get().rows), expectedSum);
        op("saved live · sum by loop", () => scan(live.rows), expectedSum);

        op("copy() · root copy", () => store.copy().rows.length, size);
        op("at(path) · create address", () =>
            Number(typeof store.at("rows", 0, "n").set === "function"),
        );
        op("at.set → get(path)", (i) => {
            cell.set(i);
            return Number(store.get("rows", 0, "n") === i);
        });
        op("update → get()", (i) => {
            store.update((d) => {
                d.rows[0].n = i;
            });
            return Number(store.get().rows[0].n === i);
        });
        op("updateFields · two addresses", (i) => {
            store.updateFields((write) => {
                write(cell, i);
                write(second, -i);
            });
            return Number(store.get("rows", 1, "n") === -i);
        });
        op("set · replace root", (i) => {
            store.set({ rows, step: i });
            return Number(store.get("step") === i);
        });
        op("update · rollback", (i) => {
            try {
                store.update((d) => {
                    d.rows[0].n = i;
                    throw abort;
                });
            } catch (e) {
                if (e !== abort) throw e;
            }
            return Number(store.get("rows", 0, "n") === 0);
        });
        const select = store.createSelector((s) => s.rows[0].n);
        const computed = createComputedState(
            () => store.get("rows", 0, "n"),
            [store],
        );
        const total = store.sumBy("rows", "n");
        op("sumBy · read total", () => total.get(), expectedSum);
        op("at.set → sumBy.get", (i) => {
            cell.set(i);
            return Number(total.get() === expectedSum + i);
        });
        op("at.set → selector.get", (i) => {
            cell.set(i);
            return Number(select.get() === i);
        });
        op("at.set → computed.get", (i) => {
            cell.set(i);
            return Number(computed.get() === i);
        });
        op("getRevision", () => Number(Number.isInteger(store.getRevision())));
        op("subscribe → unsubscribe", () => {
            const stop = store.subscribe(() => {});
            stop();
            return 1;
        });
        op("at.subscribe → publish → unsubscribe", (i) => {
            let called = 0;
            const stop = cell.subscribe(() => called++);
            cell.set(i);
            stop();
            return called;
        });
        const separate = createState(0);
        op("subscribe → unsubscribeAll → getActiveSubscribersCount", () => {
            separate.subscribe(() => {});
            separate.unsubscribeAll();
            return Number(separate.getActiveSubscribersCount() === 0);
        });
        op("computed · copy and getRevision", () =>
            Number(
                computed.copy() === 128 &&
                    Number.isInteger(computed.getRevision()),
            ),
        );
        op("computed · subscribe, unsubscribeAll and count", () => {
            computed.subscribe(() => {});
            computed.unsubscribeAll();
            return Number(computed.getActiveSubscribersCount() === 0);
        });
        op(
            "createState → createSelector → get",
            () =>
                createState(7)
                    .createSelector((x) => x + 1)
                    .get(),
            8,
        );
        op(
            "createState → createComputedState → get",
            () => {
                const source = createState(7);
                return createComputedState(
                    () => source.get() + 1,
                    [source],
                ).get();
            },
            8,
        );
        op(
            "createState → sumBy → first get",
            () => createState({ rows }).sumBy("rows", "n").get(),
            expectedSum,
        );
    }
    for (const size of [32, 1024]) {
        const rows = Array.from({ length: size }, () => ({ n: 0 }));
        const readers = [
            ["field via get(path)", (store) => () => store.get("rows", 0, "n")],
            [
                "field via live",
                (store) => {
                    const view = store.live();
                    return () => view.rows[0].n;
                },
            ],
            ["field via get()", (store) => () => store.get().rows[0].n],
            ["total via sumBy", (store) => store.sumBy("rows", "n").get],
            [
                "total via live",
                (store) => {
                    const view = store.live();
                    return () => view.rows.reduce((v, r) => v + r.n, 0);
                },
            ],
            [
                "total via get()",
                (store) => () => store.get().rows.reduce((v, r) => v + r.n, 0),
            ],
        ];
        for (const [label, prepare] of readers) {
            const store = createState({ rows });
            const address = store.at("rows", 0, "n");
            const read = prepare(store);
            record(
                size + " rows · at.set → " + label,
                (i) => {
                    address.set(i);
                    return Number(read() === i);
                },
                1,
            );
        }
    }
    const bytes = createState({ values: new Float64Array(1024).fill(1) });
    for (const mode of ["live", "get"]) {
        for (const scan of ["index", "reduce"]) {
            record(
                "Float64Array 1024 · update → " + mode + " → " + scan,
                (i) => {
                    bytes.update((d) => {
                        d.values[0] = i;
                    });
                    const values = bytes[mode]().values;
                    let sum = 0;
                    if (scan === "reduce")
                        sum = values.reduce((n, v) => n + v, 0);
                    else
                        for (let j = 0; j < values.length; j++)
                            sum += values[j];
                    return Number(sum === 1023 + i);
                },
                1,
            );
        }
    }
    const batched = createState(0, { batch: true });
    let deliveries = 0;
    const stop = batched.subscribe(() => deliveries++);
    const batches = [];
    for (let round = 0; round < 7; round++) {
        const before = deliveries,
            start = performance.now();
        for (let i = 1; i <= 128; i++) batched.set(i);
        await Promise.resolve();
        batches.push(performance.now() - start);
        assert.equal(batched.get(), 128);
        assert.equal(deliveries - before, 1, "batched delivery");
    }
    stop();
    results.push({
        label: "Scalar · batch: 128 set → one delivery",
        count: 128,
        samples: batches,
    });
    const values = Array.from({ length: 128 }, (_, i) => i);
    const t = createTable({ n: values }),
        col = t.column("n");
    const table = (label, run, expected = 1) =>
        record("Table 128 · " + label, run, expected);
    table("createTable → length", () => createTable({ n: values }).length, 128);
    table("at → field", () => t.at(63).n, 63);
    table("row snapshot", () => t.snapshot(63).n, 63);
    table("column → at", () => t.column("n").at(63), 63);
    table("column.sum", () => col.sum(), 8128);
    table("column.toArray", () => col.toArray()[63], 63);
    table("every", () => Number(t.every(["n"], (x) => x >= 0)));
    table("update → column.set", (i) => {
        t.update(() => col.set(0, i));
        return Number(col.at(0) === i);
    });
    table(
        "subscribeCell and subscribe → update → unsubscribe",
        (i) => {
            let calls = 0;
            const a = t.subscribe(() => calls++),
                b = t.subscribeCell(0, "n", () => calls++);
            t.update(() => col.set(0, i));
            a();
            b();
            return calls;
        },
        2,
    );
    const reverse = values.toReversed();
    table("update → reorder", () => {
        const before = t.at(0);
        t.update(() => t.reorder(reverse));
        return Number(t.at(127) === before);
    });
    table(
        "update → rotate",
        () => {
            t.update(() => t.rotate());
            return t.length;
        },
        128,
    );
    return results;
}
const abort = new Error("rollback probe");
module.exports = { measureOperations };
