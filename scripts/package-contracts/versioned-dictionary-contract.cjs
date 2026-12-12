"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { types } = require("node:util");
const { createState } = require(require("node:path").resolve(process.argv[2]));

function prepared() {
    const d = Object.create(null);
    for (let i = 0; i < 256; i++) d["k" + i] = { n: i };
    const sym = Symbol("hidden");
    Object.defineProperty(d, sym, { value: 3, enumerable: false });
    const store = createState({ d });
    store.update((s) => {
        delete s.d.k0;
        s.d.a = { n: 12 };
    });
    store.get();
    store.update((s) => {
        delete s.d.k1;
        s.d.b = { n: 13 };
    });
    const old = store.get();
    assert.equal(types.isProxy(old.d), true, "control must exercise overlay");
    return { store, old, sym };
}

test("unread old key survives deletion and same-key reinsertion, order and descriptors remain historical", () => {
    const { store, old, sym } = prepared();
    store.update((s) => {
        delete s.d.b;
        s.d.c = { n: 14 };
    });
    const between = store.get();
    store.update((s) => {
        s.d.b = { n: 99 };
    });
    const after = store.get();
    assert.deepEqual(old.d.b, { n: 13 });
    assert.equal(between.d.b, undefined);
    assert.deepEqual(after.d.b, { n: 99 });
    assert.deepEqual(Object.keys(after.d).slice(-3), ["a", "c", "b"]);
    assert.equal(Object.keys(old.d).at(-1), "b");
    assert.equal(Object.getOwnPropertyDescriptor(old.d, sym).enumerable, false);
    assert.equal(Object.getPrototypeOf(old.d), null);
    assert.equal(Reflect.ownKeys(old.d).at(-1), sym);
    assert.equal(Object.isFrozen(old.d), true);
});

test("root notifications, failed transaction, attempted writes, later scalar edits and skipped revisions", () => {
    const { store, old } = prepared();
    const seen = [];
    const stop = store.subscribe((s) => seen.push(s));
    assert.throws(
        () =>
            store.update((d) => {
                delete d.d.b;
                throw Error("cancel");
            }),
        /cancel/,
    );
    assert.equal(store.get(), old);
    assert.equal(seen.length, 0);
    assert.throws(() => {
        old.d.b.n = 0;
    });
    assert.throws(() => {
        delete old.d.k8;
    });
    assert.throws(() => Object.defineProperty(old.d, "new", { value: 1 }));
    const addr = store.at("d", "b", "n");
    addr.set(20);
    assert.equal(seen[0].d.b.n, 20);
    assert.equal(old.d.b.n, 13);
    stop();
    for (let i = 0; i < 40; i++)
        store.update((d) => {
            delete d.d["k" + (2 + i)];
            d.d["p" + i] = { n: i };
        });
    assert.equal(store.get().d.p39.n, 39);
    assert.equal(old.d.k2.n, 2);
    store.set(old);
    assert.equal(store.get("d", "b", "n"), 13);
});

test("fallback preserves aliases, backreferences and a held lazy branch across a store replacement", () => {
    const { store, old } = prepared();
    store.update((d) => {
        d.d.alias = d.d.b;
    });
    const a = store.get();
    assert.equal(a.d.alias, a.d.b);
    store.update((d) => {
        d.d.loop = d;
    });
    const cycle = store.get();
    assert.equal(cycle.d.loop, cycle);
    store.set({ d: { x: { n: 1 } } });
    assert.equal(old.d.b.n, 13);
    assert.equal(a.d.loop, undefined);
    assert.equal(cycle.d.loop.d, cycle.d);
});
