"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { resolve } = require("node:path");
const { createState } = require(resolve(process.argv[2]));

test("retained records match native own-key order, descriptors and values through long insert/delete churn", () => {
    const d = Object.create(null);
    const symbols = [Symbol("same"), Symbol("same")];
    const rotating = Array.from({ length: 160 }, (_, i) => "initial-" + i);
    for (const key of [
        ...rotating,
        "90",
        "4",
        "constructor",
        "__proto__",
        ...symbols,
    ])
        d[key] = String(key);
    Object.defineProperty(d, "quiet", { value: 0, enumerable: false });
    const store = createState({ d });
    const snapshots = [];
    for (let i = 0; i < 500; i++) {
        const slot = i % rotating.length;
        const remove = rotating[slot];
        const add =
            i % 11 === 0
                ? String(1000 + i)
                : i % 13 === 0
                  ? Symbol("same")
                  : "row-" + i;
        store.update((draft) => {
            delete draft.d[remove];
            draft.d[add] = i;
        });
        delete d[remove];
        d[add] = i;
        rotating[slot] = add;
        const snapshot = store.get().d;
        assert.equal(snapshot[add], i);
        if ([1, 100, 499].includes(i))
            snapshots.push([snapshot, Object.getOwnPropertyDescriptors(d)]);
    }
    for (const [snapshot, descriptors] of snapshots) {
        const keys = Reflect.ownKeys(descriptors);
        assert.equal(Object.getPrototypeOf(snapshot), null);
        assert.deepEqual(Reflect.ownKeys(snapshot), keys);
        assert.deepEqual(
            Object.keys(snapshot),
            keys.filter(
                (k) => typeof k === "string" && descriptors[k].enumerable,
            ),
        );
        assert.equal(Object.isFrozen(snapshot), true);
        for (const k of keys)
            assert.deepEqual(Object.getOwnPropertyDescriptor(snapshot, k), {
                value: descriptors[k].value,
                enumerable: descriptors[k].enumerable,
                writable: false,
                configurable: false,
            });
    }
});

test("skipped publications keep the order of the last insertion, including after index fallback", () => {
    const d = Object.fromEntries(
        Array.from({ length: 300 }, (_, i) => ["k" + i, i]),
    );
    const store = createState({ d });
    function replace(from, to, value) {
        store.update((s) => {
            delete s.d[from];
            s.d[to] = value;
        });
        delete d[from];
        d[to] = value;
    }
    replace("k0", "a", 0);
    store.get();
    replace("k1", "b", 1);
    const held = store.get().d;
    replace("a", "c", 2);
    replace("b", "a", 3);
    replace("c", "d", 4);
    replace("d", "b", 5);
    function verify() {
        const current = store.get().d;
        assert.deepEqual(Reflect.ownKeys(current), Reflect.ownKeys(d));
        for (const k of Object.keys(d)) assert.equal(current[k], d[k]);
    }
    verify();
    for (let i = 2; i < 160; i++) replace("k" + i, "t" + i, i);
    verify();
    assert.equal(held.a, 0);
    assert.equal(held.b, 1);
    assert.equal(held.k159, 159);
    assert.equal(held.t159, undefined);
});
