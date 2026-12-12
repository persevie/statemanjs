"use strict";
const assert = require("node:assert/strict");
const { names, open } = require("./stores.cjs");

const excluded = new Set([
    "function",
    "class",
    "private class",
    "getter",
    "RegExp",
    "Promise",
    "WeakMap",
    "WeakSet",
    "Blob",
    "File",
    "URL",
    "Buffer",
    "SharedArrayBuffer",
    "resizable ArrayBuffer",
]);

class Entry {
    n = 7;
    read() {
        return this.n;
    }
}
class PrivateEntry {
    #n = 7;
    read() {
        return this.#n;
    }
}
const key = {},
    token = Symbol("token");
const fixtures = [
    ...[null, undefined, true, 7, "text", 7n, token].map((value) => [
        value === null ? "null" : typeof value,
        () => value,
        (x) => Object.is(value, x),
    ]),
    ["record", () => ({ n: 7 }), (x) => x.n === 7],
    ["array", () => [1, 7], (x) => x[1] === 7],
    [
        "aliases",
        () => {
            const a = { n: 7 };
            return { a, b: a };
        },
        (x) => x.a === x.b && x.a.n === 7,
    ],
    [
        "cycle",
        () => {
            const a = {};
            a.self = a;
            return a;
        },
        (x) => x.self === x,
    ],
    ["Date", () => new Date(7), (x) => x.getTime() === 7],
    ["Map", () => new Map([["n", 7]]), (x) => x.get("n") === 7],
    ["Set", () => new Set([7]), (x) => x.has(7)],
    [
        "ArrayBuffer",
        () => new ArrayBuffer(16),
        (x) => x.byteLength === 16 && x.slice(0, 4).byteLength === 4,
    ],
    [
        "DataView",
        () => new DataView(new Uint8Array([7]).buffer),
        (x) => x.getUint8(0) === 7,
    ],
    [
        "shared byte views",
        () => {
            const a = Uint8Array.of(7);
            return { a, b: new DataView(a.buffer) };
        },
        (x) => x.a.buffer === x.b.buffer && x.b.getUint8(0) === 7,
    ],
    ...[
        Int8Array,
        Uint8Array,
        Uint8ClampedArray,
        Int16Array,
        Uint16Array,
        Int32Array,
        Uint32Array,
        Float32Array,
        Float64Array,
        BigInt64Array,
        BigUint64Array,
        globalThis.Float16Array,
    ]
        .filter(Boolean)
        .map((Type) => {
            const n = [BigInt64Array, BigUint64Array].includes(Type) ? 7n : 7;
            return [
                Type.name,
                () => Type.of(n),
                (x) => x.length === 1 && x[0] === n,
            ];
        }),
    ["function", () => () => 7, (x) => x() === 7],
    ["class", () => new Entry(), (x) => x instanceof Entry && x.read() === 7],
    ["private class", () => new PrivateEntry(), (x) => x.read() === 7],
    [
        "getter",
        () => ({
            get n() {
                return 7;
            },
        }),
        (x) => x.n === 7,
    ],
    ["RegExp", () => /abc/, (x) => x.test("abc")],
    ["Promise", () => Promise.resolve(7), async (x) => (await x) === 7],
    ["WeakMap", () => new WeakMap([[key, 7]]), (x) => x.get(key) === 7],
    ["WeakSet", () => new WeakSet([key]), (x) => x.has(key)],
    ["Blob", () => new Blob(["abc"]), async (x) => (await x.text()) === "abc"],
    [
        "File",
        () => new File(["abc"], "a"),
        async (x) => x.name === "a" && (await x.text()) === "abc",
    ],
    ["URL", () => new URL("https://example.org/a"), (x) => x.pathname === "/a"],
    [
        "Buffer",
        () => Buffer.from([7]),
        (x) => Buffer.isBuffer(x) && x.readUInt8(0) === 7,
    ],
    [
        "SharedArrayBuffer",
        () => new SharedArrayBuffer(16),
        (x) => x.byteLength === 16,
    ],
    [
        "resizable ArrayBuffer",
        () => new ArrayBuffer(16, { maxByteLength: 32 }),
        (x) => x.resizable && x.maxByteLength === 32,
    ],
];
async function probe(library, mode, make, check) {
    let phase = "create";
    try {
        const state = open(library, {
            value: mode === "create" ? make() : 0,
        });
        if (mode === "replace") {
            phase = "set";
            state.set({ value: make() });
        }
        phase = "read";
        const value = library === "StatemanJS" ? state.version() : state.read();
        return (await check(value.value)) ? "ok" : "value mismatch";
    } catch (error) {
        return phase + ": " + error.name;
    }
}
async function storageTypes() {
    const cases = {};
    for (const [label, make, check] of fixtures) {
        cases[label] = {};
        for (const library of names) {
            cases[label][library] = {};
            for (const mode of ["create", "replace"])
                cases[label][library][mode] = await probe(
                    library,
                    mode,
                    make,
                    check,
                );
        }
    }
    for (const [label, { StatemanJS: result }] of Object.entries(cases)) {
        const expected = excluded.has(label)
            ? { create: "create: TypeError", replace: "set: TypeError" }
            : { create: "ok", replace: "ok" };
        assert.deepEqual(result, expected, label);
    }
    return cases;
}
module.exports = { storageTypes };
