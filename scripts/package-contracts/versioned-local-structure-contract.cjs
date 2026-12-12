"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { resolve } = require("node:path");
const { createState } = require(resolve(process.argv[2]));

test("late reflection across mixed churn preserves native order, membership, descriptors and protected aliases", () => {
    const hidden = Symbol("alias");
    const shared = { sent: 0 };
    const records = Object.fromEntries(
        Array.from({ length: 256 }, (_, i) => ["f" + i, { sent: i }]),
    );
    Object.defineProperty(records, hidden, {
        value: shared,
        enumerable: false,
        configurable: true,
    });
    records.a = shared;
    records.constructor = { sent: -1 };
    const store = createState({ records });
    const addr = store.at("records", "a", "sent");
    const live = store.live().records.a;
    store.get();
    addr.set(1);
    shared.sent = 1;
    store.get();
    const held = [];
    function capture() {
        const root = store.get();
        held.push({
            root,
            keys: Reflect.ownKeys(records),
            descriptors: Reflect.ownKeys(records).map((k) => {
                const d = Object.getOwnPropertyDescriptor(records, k);
                return [d.enumerable, d.value?.sent, d.value === shared];
            }),
        });
    }
    const rotations = Array.from({ length: 20 }, (_, i) => "f" + i);
    for (let i = 0; i < 320; i++) {
        const slot = i % rotations.length;
        const old = rotations[slot];
        const next =
            i % 7 === 0
                ? Symbol("repeat")
                : i % 5 === 0
                  ? String(1000 + i)
                  : "queue" + i;
        store.update((d) => {
            delete d.records[old];
            d.records[next] = d.records.a;
        });
        delete records[old];
        records[next] = shared;
        rotations[slot] = next;
        store.get();
        addr.set(i + 2);
        shared.sent = i + 2;
        if (i % 67 === 0) capture();
        else store.get();
    }
    store.update((d) => {
        delete d.records.constructor;
        delete d.records[hidden];
    });
    delete records.constructor;
    delete records[hidden];
    const removed = store.get();
    assert.equal(removed.records.constructor, Object);
    assert.equal(Object.hasOwn(removed.records, "constructor"), false);
    store.update((d) => {
        d.records[hidden] = undefined;
        d.records.constructor = null;
        d.records.__proto__ = d.records.a;
    });
    Object.defineProperty(records, hidden, {
        value: undefined,
        enumerable: true,
        configurable: true,
    });
    records.constructor = null;
    Object.defineProperty(records, "__proto__", {
        value: shared,
        enumerable: true,
    });
    capture();
    assert.equal(live.sent, 321);
    for (const { root, keys, descriptors } of held) {
        const dict = root.records;
        assert.deepEqual(Reflect.ownKeys(dict), keys);
        keys.forEach((k, i) => {
            const [enumerable, sent, alias] = descriptors[i];
            const d = Object.getOwnPropertyDescriptor(dict, k);
            assert.equal(d.enumerable, enumerable);
            assert.equal(d.configurable, false);
            assert.equal(d.writable, false);
            assert.equal(d.value?.sent, sent);
            if (alias) assert.equal(d.value, dict.a);
        });
    }
});

test("unobserved deletion/reinsertion detaches the old owner and retains the new alias on subsequent writes", () => {
    const records = Object.fromEntries(
        Array.from({ length: 160 }, (_, i) => ["f" + i, { sent: i }]),
    );
    records.a = records.f0;
    const store = createState({ records });
    store.get();
    store.at("records", "f0", "sent").set(5);
    const first = store.get();
    store.update((d) => {
        delete d.records.a;
    });
    store.update((d) => {
        d.records.a = d.records.f1;
    });
    const second = store.get();
    store.at("records", "f0", "sent").set(6);
    assert.equal(store.get().records.a.sent, 1);
    store.at("records", "f1", "sent").set(7);
    const last = store.get();
    assert.equal(last.records.a, last.records.f1);
    assert.equal(last.records.a.sent, 7);
    assert.equal(last.records.f0.sent, 6);
    assert.equal(first.records.a.sent, 5);
    assert.equal(second.records.a.sent, 1);
});
