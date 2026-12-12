"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { resolve } = require("node:path");
const { createState } = require(resolve(process.argv[2]));

function files() {
    return Object.fromEntries(
        Array.from({ length: 192 }, (_, i) => ["file" + i, { sent: 0 }]),
    );
}

test("unread alias and descriptors survive the transition from sparse updates to structural history", () => {
    const records = files();
    const hidden = Symbol("alias");
    Object.defineProperty(records, hidden, { value: records.file0 });
    const store = createState({ records });
    const baseline = store.get();
    const address = store.at("records", hidden, "sent");
    address.set(1);
    const held = store.get();
    address.set(2);
    store.at("records", "file1", "sent").set(5);
    const second = store.get();
    store.update((d) => {
        delete d.records.file0;
        d.records.newKey = { sent: 9 };
    });
    const now = store.get();
    assert.equal(baseline.records[hidden].sent, 0);
    assert.deepEqual(Reflect.ownKeys(held.records), Reflect.ownKeys(records));
    assert.deepEqual(Object.getOwnPropertyDescriptor(held.records, hidden), {
        value: held.records.file0,
        enumerable: false,
        configurable: false,
        writable: false,
    });
    assert.equal(held.records.file0.sent, 1);
    assert.equal(second.records[hidden], second.records.file0);
    assert.equal(second.records.file1.sent, 5);
    assert.equal(second.records.file0.sent, 2);
    assert.equal("newKey" in held.records, false);
    assert.equal("file0" in now.records, false);
    assert.equal(now.records[hidden].sent, 2);
    assert.equal(now.records.newKey.sent, 9);
    assert.throws(() => {
        held.records.file0 = {};
    });
});

test("intervening unobserved scalar and structural publications cannot reuse a stale base", () => {
    const store = createState({ records: files() });
    const first = store.get();
    store.at("records", "file0", "sent").set(2);
    store.update((d) => {
        d.records.extra = { sent: 1 };
    });
    store.at("records", "file1", "sent").set(3);
    const last = store.get();
    assert.equal(last.records.extra.sent, 1);
    assert.equal(last.records.file0.sent, 2);
    assert.equal(last.records.file1.sent, 3);
    assert.equal(first.records.extra, undefined);
    assert.equal(first.records.file0.sent, 0);
});
