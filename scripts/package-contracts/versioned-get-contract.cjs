"use strict";
const assert = require("node:assert/strict");
const { resolve } = require("node:path");
const test = require("node:test");
const { createState } = require(resolve(process.argv[2]));

test("point reads resolve current positions; retained snapshots and live rows have independent lifetimes", () => {
    const input = [
        { id: "a", sent: 0 },
        { id: "b", sent: 7 },
    ];
    const state = createState(input);
    const saved = state.get(0),
        live = state.live()[0],
        position = state.at(0, "sent");
    const unsubscribe = position.subscribe((value) =>
        assert.equal(state.get(0, "sent"), value),
    );
    assert.deepEqual(Object.keys(position).sort(), ["set", "subscribe"]);
    assert.equal(state.snapshot, undefined);
    const root = state.get();
    assert.equal(root, state.get());
    assert.equal(saved, state.get(0));
    input[0].sent = 99;
    assert.equal(state.get(0, "sent"), 0);
    assert.throws(() => {
        saved.sent = 2;
    });
    assert.throws(() => {
        live.sent = 2;
    });
    assert.throws(() => root.pop());
    assert.equal(state.get(17, "sent"), undefined);
    position.set(42);
    state.update((d) => d.reverse());
    assert.equal(state.live()[1], live);
    assert.equal(state.get(0, "sent"), 7);
    assert.equal(state.get(1, "sent"), 42);
    assert.equal(saved.sent, 0);
    assert.equal(root[0].sent, 0);
    assert.equal(live.sent, 42);
    unsubscribe();
});

test("selected subgraphs protect nested values, native objects, shared nodes, cycles and byte aliases", () => {
    const bytes = new Uint8Array([5, 6]);
    const child = { n: 1 };
    const branch = {
        child,
        alias: child,
        map: new Map([["x", child]]),
        set: new Set([child]),
        bytes,
        data: new DataView(bytes.buffer),
    };
    branch.self = branch;
    const state = createState({ a: branch, b: branch });
    const old = state.get("a");
    assert.equal(old, state.get("b"));
    assert.equal(old.self, old);
    assert.equal(old.child, old.map.get("x"));
    assert.equal(old.alias, old.child);
    assert.equal(old.bytes.buffer, old.data.buffer);
    assert.throws(() => old.set.clear());
    assert.throws(() => old.map.set("y", {}));
    assert.throws(() => old.data.setUint8(0, 77));
    assert.throws(() => {
        old.child.n = 42;
    });
    state.update((d) => {
        d.b.child.n = 23;
        d.b.bytes[0] = 9;
    });
    assert.equal(state.get("a", "map", { key: "x" }, "n"), 23);
    assert.equal(state.get("a", "data").getUint8(0), 9);
    assert.equal(old.child.n, 1);
    assert.equal(old.bytes[0], 5);
    state.set({ a: branch, b: branch });
    assert.equal(state.get("a", "child", "n"), 1);
});

test("in-flight drafts stay private and deliveries see committed versions", () => {
    const state = createState({ row: { details: { sent: 0 } } });
    const address = state.at("row", "details", "sent");
    const rootEvents = [],
        replacements = [];
    state.subscribe((value) => rootEvents.push(value));
    state.at("row").subscribe((row) => replacements.push(row));
    let escaped;
    assert.throws(
        () =>
            state.update((d) => {
                escaped = d.row;
                d.row.details.sent = 8;
                assert.equal(state.get("row").details.sent, 0);
                throw Error("cancel");
            }),
        /cancel/,
    );
    assert.throws(() => escaped.details);
    assert.equal(rootEvents.length, 0);
    state.updateFields((write) => write(address, 2));
    state.update((d) => {
        d.row = { details: { sent: 4 } };
    });
    address.set(8);
    assert.deepEqual(
        rootEvents.map((r) => r.row.details.sent),
        [2, 4, 8],
    );
    assert.deepEqual(
        replacements.map((r) => r.details.sent),
        [4],
    );
    const scalar = createState(7);
    assert.equal(scalar.get(), 7);
    assert.equal(scalar.get("absent"), undefined);
    scalar.set(8);
    assert.equal(scalar.live(), 8);
});

test("batched row delivery captures the last committed version and then stays historical", async () => {
    const state = createState({ row: { nested: { n: 0 } } }, { batch: true });
    const rows = [];
    state.at("row").subscribe((row) => rows.push(row));
    state.update((d) => {
        d.row = { nested: { n: 1 } };
    });
    state.update((d) => {
        d.row = { nested: { n: 2 } };
    });
    await Promise.resolve();
    assert.deepEqual(
        rows.map((row) => row.nested.n),
        [2],
    );
    state.at("row", "nested", "n").set(3);
    await Promise.resolve();
    assert.equal(rows[0].nested.n, 2);
    assert.equal(state.get("row", "nested", "n"), 3);
});
