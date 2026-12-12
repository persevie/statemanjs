"use strict";
const assert = require("node:assert/strict");
const { writeFileSync } = require("node:fs");
const { open, names } = require("./stores.cjs");
const { versions } = require("./versions.cjs");
const { storageTypes } = require("./storage.cjs");
const change = {
    edit: (root, n) => {
        root.row.n = n;
    },
    replace: (root, n) => ({ ...root, row: { ...root.row, n } }),
};
function exercise(name) {
    const make = (input) => {
        if (name !== "StatemanJS") return open(name, input, change);
        const s = require("../packages/statemanjs").createState(input);
        return {
            read: s.get,
            live: s.live,
            change: (n) => s.update((d) => change.edit(d, n)),
            draft: s.update,
            subscribe: (_select, notify) => s.subscribe(notify),
        };
    };
    function attempt(fn) {
        try {
            fn();
            return "returned";
        } catch (e) {
            return e.name;
        }
    }
    const input = { row: { n: 1 } };
    const store = make(input);
    const inputWrite = attempt(() => {
        input.row.n = 2;
    });
    const afterExternal = store.read().row.n;
    const previous = store.read();
    const live = store.live?.();
    store.change(3);
    const previousAfterCommit = previous.row.n;
    const publicWrite = attempt(() => {
        store.read().row.n = 4;
    });
    const afterPublicWrite = store.read().row.n;
    const buffer = make({ values: new Float64Array([1, 2]) });
    const typedWrite = attempt(() => {
        buffer.read().values[1] = 7;
    });
    const typedAfterWrite = buffer.read().values[1];
    let abort;
    if (store.draft) {
        const isolated = make({ row: { n: 1 } });
        let calls = 0;
        isolated.subscribe(
            (s) => s.row.n,
            () => {
                calls++;
            },
        );
        const error = attempt(() =>
            isolated.draft((d) => {
                d.row.n = 9;
                throw Error("intentional abort");
            }),
        );
        abort = { error, stored: isolated.read().row.n, calls };
    }
    return {
        inputWrite,
        afterExternal,
        previousAfterCommit,
        publicWrite,
        afterPublicWrite,
        typedWrite,
        typedAfterWrite,
        liveAfterCommit: live?.row.n,
        abort,
    };
}
async function checkContracts(destination) {
    const guarantees = Object.fromEntries(
        names.map((name) => [name, exercise(name)]),
    );
    const own = guarantees.StatemanJS;
    assert.equal(own.afterExternal, 1);
    assert.equal(own.previousAfterCommit, 1);
    assert.equal(own.afterPublicWrite, 3);
    assert.equal(own.typedAfterWrite, 2);
    assert.equal(own.liveAfterCommit, 3);
    assert.deepEqual(own.abort, { error: "Error", stored: 1, calls: 0 });
    const types = await storageTypes();
    writeFileSync(
        destination,
        JSON.stringify(
            { node: process.version, versions, guarantees, types },
            null,
            2,
        ) + "\n",
    );
}
module.exports = { checkContracts };
