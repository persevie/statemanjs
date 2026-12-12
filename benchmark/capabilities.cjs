"use strict";
process.env.NODE_ENV = "production";
const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const { names, open } = require("./stores.cjs");
const { measureOperations } = require("./operations.cjs");

const cases = {
    transfer: {
        label: "Transfer between accounts",
        input: () => ({ a: 1000, b: 0 }),
        edit(d, i) {
            d.a -= 1;
            d.b += 1;
        },
        replace(s) {
            return { a: s.a - 1, b: s.b + 1 };
        },
        expected(i) {
            return [1000 - i, i];
        },
        // Observe an account, then read both balances from inside its notification.
        notify: () => true,
    },
    form: {
        label: "Form with a single-field subscription",
        input: () => ({ a: 0, b: 0 }),
        edit(d, i) {
            d.b = i;
            d.a = Math.floor(i / 4);
        },
        replace(s, i) {
            return { ...s, b: i, a: Math.floor(i / 4) };
        },
        expected(i) {
            return [Math.floor(i / 4), i];
        },
        notify: (i) => i % 4 === 0,
    },
};

cases.remount = {
    ...cases.form,
    label: "Form remount and version history",
    remount: true,
};

function trial(name, fixture) {
    const input = fixture.input();
    const store = open(
        name,
        input,
        fixture,
        name === "ReduxToolkit" ? "listeners" : "standard",
    );
    const read = store.version ?? store.read;
    const previous = read();
    const initial = fixture.expected(0);
    const observed = [];
    let step = 0;
    const attach = () =>
        store.select(
            (s) => s.a,
            ["a"],
            () => {
                const s = read();
                observed.push([step, s.a, s.b]);
            },
        );
    let stop = attach();
    const versions = [[0, previous]];
    const results = [];
    const start = performance.now();
    for (step = 1; step <= 128; step++) {
        store.change(step);
        const s = read();
        results.push([s.a, s.b]);
        if (fixture.remount && step % 16 === 0) {
            versions.push([step, s]);
            stop();
            stop = attach();
        }
    }
    const ms = performance.now() - start;
    let missing = 0,
        extra = 0,
        inconsistent = 0,
        wrong = 0;
    for (let i = 1; i <= 128; i++) {
        const calls = observed.filter(([id]) => id === i);
        const [a, b] = fixture.expected(i);
        const wanted = Number(fixture.notify(i));
        missing += Math.max(0, wanted - calls.length);
        extra += Math.max(0, calls.length - wanted);
        inconsistent += calls.filter(([, x, y]) => x !== a || y !== b).length;
        wrong += Number(results[i - 1][0] !== a || results[i - 1][1] !== b);
    }
    const history = versions.every(([i, s]) => {
        const [a, b] = fixture.expected(i);
        return s.a === a && s.b === b;
    });
    stop();
    const count = observed.length;
    for (step = 129; step <= 132; step++) store.change(step);
    // Challenge each alias on a fresh instance so one failed guarantee cannot mask another.
    const inputProbe = fixture.input();
    const isolated = open(name, inputProbe, fixture);
    try {
        inputProbe.a = -100;
    } catch (e) {
        if (!(e instanceof TypeError)) throw e;
    }
    const inputIsolated = isolated.read().a === initial[0];
    const exposed = read();
    try {
        exposed.a = -100;
    } catch (e) {
        if (!(e instanceof TypeError)) throw e;
    }
    const publicProtected = store.read().a === fixture.expected(132)[0];
    const failed = open(name, fixture.input(), fixture);
    let failedCalls = 0;
    const unlisten = failed.subscribe(
        (s) => s.a,
        () => failedCalls++,
    );
    const rejection = new Error("cancel");
    const validate = (next) => {
        if (next.a < 0) throw rejection;
        return next;
    };
    try {
        if (failed.draft)
            failed.draft((d) => {
                d.a = -100;
                validate(d);
            });
        else {
            failed.set(validate({ ...failed.read(), a: -100 }));
        }
    } catch (e) {
        if (e !== rejection) throw e;
    }
    unlisten();
    const rollback = failed.read().a === initial[0] && failedCalls === 0;
    const result = {
        ms,
        inputIsolated,
        publicProtected,
        rollback,
        failedCalls,
        abortMode: failed.draft ? "draft" : "beforeSet",
        wrong,
        missing,
        extra,
        inconsistent,
        delivered: count,
        afterStop: observed.length - count,
        history,
    };
    if (name === "StatemanJS") {
        for (const field of [
            "wrong",
            "missing",
            "extra",
            "inconsistent",
            "afterStop",
        ])
            assert.equal(result[field], 0, field);
        for (const key of [
            "history",
            "inputIsolated",
            "publicProtected",
            "rollback",
        ])
            assert.equal(result[key], true, key);
    }
    return result;
}
async function run(directory) {
    const workflows = {};
    for (const [id, fixture] of Object.entries(cases)) {
        const samples = {};
        for (let round = 0; round < names.length; round++)
            for (let j = 0; j < names.length; j++) {
                const name = names[(j + round) % names.length];
                (samples[name] ??= []).push(trial(name, fixture));
            }
        workflows[id] = { label: fixture.label, samples };
    }
    const operations = await measureOperations();
    const hashes = Object.fromEntries(
        [
            "capabilities.cjs",
            "operations.cjs",
            "stores.cjs",
            "../packages/statemanjs/statemanjs.js",
        ].map((file) => [
            file,
            createHash("sha256")
                .update(readFileSync(join(__dirname, file)))
                .digest("hex"),
        ]),
    );
    writeFileSync(
        join(directory, "capabilities.json"),
        JSON.stringify({
            workflows,
            operations,
            hashes,
            node: process.version,
        }) + "\n",
    );
}
if (require.main === module)
    run(process.argv[2]).catch((e) => {
        console.error(e);
        process.exitCode = 1;
    });
