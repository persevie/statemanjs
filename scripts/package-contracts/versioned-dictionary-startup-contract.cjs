"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { resolve } = require("node:path");
const { createState } = require(resolve(process.argv[2]));

test("first dictionary observation preserves prototype, hidden root and special row keys on reimport", () => {
    const key = Symbol("files");
    const records = Object.create(null);
    const shared = { sent: 3 };
    for (let i = 0; i < 160; i++) records["f" + i] = { sent: i };
    records.__proto__ = shared;
    Object.defineProperty(records, "constructor", { value: shared });
    const input = Object.defineProperty({}, key, { value: records });
    const store = createState(input);
    shared.sent = 500;
    const before = store.get();
    const imported = createState(before);
    assert.equal(Object.getPrototypeOf(before[key]), null);
    assert.equal(
        Object.getOwnPropertyDescriptor(before, key).enumerable,
        false,
    );
    assert.equal(
        Object.getOwnPropertyDescriptor(before[key], "constructor").enumerable,
        false,
    );
    assert.deepEqual(Reflect.ownKeys(before[key]), Reflect.ownKeys(records));
    assert.equal(before[key].__proto__, before[key].constructor);
    assert.ok(Object.isFrozen(before[key]));
    assert.throws(() => {
        before[key].constructor.sent = 99;
    });
    store.at(key, "constructor", "sent").set(7);
    assert.equal(store.get()[key].__proto__.sent, 7);
    assert.equal(before[key].constructor.sent, 3);
    assert.equal(imported.get()[key].__proto__.sent, 3);
});

test("ineligible last entry preserves aliases and binary history across a failed and successful transaction", () => {
    const records = Object.fromEntries(
        Array.from({ length: 160 }, (_, i) => ["f" + i, { sent: i }]),
    );
    records.tail = { bytes: new Uint8Array([5]), first: records.f0 };
    const store = createState({ records });
    const old = store.get();
    assert.equal(old.records.tail.first, old.records.f0);
    assert.throws(
        () =>
            store.update((d) => {
                d.records.tail.bytes[0] = 77;
                d.records.f0.sent = 88;
                throw Error("rollback");
            }),
        /rollback/,
    );
    assert.equal(store.get(), old);
    store.update((d) => {
        d.records.tail.bytes[0] = 10;
        d.records.f0.sent = 11;
    });
    const current = store.get();
    assert.equal(current.records.tail.first.sent, 11);
    assert.equal(current.records.tail.bytes[0], 10);
    assert.equal(old.records.tail.first.sent, 0);
    assert.equal(old.records.tail.bytes[0], 5);
});
