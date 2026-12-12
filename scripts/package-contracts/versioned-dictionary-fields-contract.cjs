"use strict";
const assert = require("node:assert/strict");
const test = require("node:test");
const { resolve } = require("node:path");
const { createState } = require(resolve(process.argv[2]));

function fixture() {
    const row = { sent: 0 };
    const hidden = Symbol("same row");
    const records = Object.create(null);
    for (let i = 0; i < 320; i++) records["f" + i] = { sent: i };
    records.f0 = row;
    records.other = row;
    Object.defineProperty(records, hidden, { value: row, enumerable: false });
    return { store: createState({ records }), hidden };
}

test("all aliases advance together, retained snapshots and descriptor order survive first and skipped row edits", () => {
    const { store, hidden } = fixture();
    const before = store.get().records;
    const keys = Reflect.ownKeys(before);
    const live = store.live().records.f0;
    const sent = store.at("records", "f0", "sent");
    const events = [];
    const aliasEvents = [];
    const stop = store.subscribe((root) => events.push(root.records));
    const off = store
        .at("records", "other", "sent")
        .subscribe((n) => aliasEvents.push(n));
    sent.set(8);
    store.update((d) => {
        d.records.other.sent = 9;
    });
    stop();
    off();
    for (let i = 1; i <= 8; i++)
        store.at("records", "f" + i, "sent").set(500 + i);
    store.at("records", hidden, "sent").set(10);
    const now = store.get().records;
    assert.equal(before.f0.sent, 0);
    assert.deepEqual(aliasEvents, [8, 9]);
    assert.deepEqual(
        events.map((r) => r[hidden].sent),
        [8, 9],
    );
    for (const r of [before, ...events, now]) {
        assert.equal(r.f0, r.other);
        assert.equal(r.other, r[hidden]);
        assert.deepEqual(Reflect.ownKeys(r), keys);
        assert.equal(
            Object.getOwnPropertyDescriptor(r, hidden).enumerable,
            false,
        );
    }
    assert.throws(() => {
        now.f0.sent = 100;
    });
    assert.equal(now.f0.sent, 10);
    assert.equal(live.sent, 10);
    assert.equal(before.f8.sent, 8);
    assert.equal(now.f8.sent, 508);
});

test("structural edits refresh membership, mixed unread revisions, rollback, bulk write and root replacement", () => {
    const { store, hidden } = fixture();
    const f0 = store.at("records", "f0", "sent");
    f0.set(20);
    store.get();
    f0.set(21);
    const retained = store.get();
    store.update((d) => {
        delete d.records.other;
        d.records.alias = d.records.f0;
    });
    const structural = store.get();
    store.update((d) => {
        d.records.alias.sent = 22;
    });
    const next = store.get();
    assert.equal(next.records.alias, next.records[hidden]);
    assert.equal(next.records.other, undefined);
    assert.equal(structural.records.alias.sent, 21);
    store.update((d) => {
        delete d.records.alias;
        d.records.alias2 = d.records.f1;
    });
    f0.set(23);
    store.at("records", "f1", "sent").set(24);
    const mixed = store.get();
    assert.equal(mixed.records.alias, undefined);
    assert.equal(mixed.records.alias2.sent, 24);
    assert.equal(mixed.records[hidden].sent, 23);
    assert.throws(
        () =>
            store.update((d) => {
                d.records.f0.sent = -2;
                throw Error("cancel");
            }),
        /cancel/,
    );
    assert.equal(store.get(), mixed);
    store.updateFields((write) => {
        write(f0, 33);
        write(store.at("records", "f1", "sent"), 44);
    });
    assert.equal(store.get().records.alias2.sent, 44);
    store.set({ records: { single: { sent: 88 } } });
    assert.equal(retained.records.other.sent, 21);
    assert.equal(store.get().records.single.sent, 88);
});

test("exceeding the skipped identity limit preserves the previous root and every changed row", () => {
    const { store } = fixture();
    store.at("records", "f0", "sent").set(-1);
    const old = store.get();
    for (let i = 0; i < 300; i++)
        store.at("records", "f" + i, "sent").set(2000 + i);
    const now = store.get();
    for (let i = 0; i < 300; i++) {
        assert.equal(now.records["f" + i].sent, 2000 + i);
        assert.equal(old.records["f" + i].sent, i || -1);
    }
});

test("rebinding a dictionary key changes its owner, even for an old address and three-way aliases", () => {
    const { store, hidden } = fixture();
    const address = store.at("records", "other", "sent");
    address.set(40);
    store.get();
    address.set(41);
    const old = store.get().records;
    store.update((d) => {
        delete d.records.other;
    });
    store.get();
    store.update((d) => {
        d.records.other = d.records.f1;
    });
    store.get();
    address.set(55);
    const changed = store.get().records;
    assert.equal(changed.other, changed.f1);
    assert.equal(changed.f0, changed[hidden]);
    assert.equal(changed[hidden].sent, 41);
    assert.equal(changed.f1.sent, 55);
    assert.equal(old.other, old[hidden]);
    assert.equal(old.f1.sent, 1);
    store.update((d) => {
        d.records.other.child = d.records;
    });
    const cyclic = store.get();
    assert.equal(cyclic.records.f1.child, cyclic.records);
    assert.equal(old.other.child, undefined);
});
