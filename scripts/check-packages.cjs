// Exercise delivered entry points and Node's server export conditions.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { createHash } = require("node:crypto");
const getModuleNames = require("./getModuleNames");

async function check() {
    execFileSync(
        process.execPath,
        [path.join(__dirname, "generate-table-projection.cjs"), "--check"],
        { stdio: "inherit" },
    );
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "statemanjs-consumer-"),
    );
    try {
        const modules = path.join(directory, "node_modules");
        const names = (await getModuleNames()).sort();
        const archives = [];
        const npmOptions = {
            cwd: directory,
            env: {
                ...process.env,
                npm_config_cache: path.join(directory, "npm-cache"),
            },
        };
        fs.writeFileSync(
            path.join(directory, "package.json"),
            '{"private":true}\n',
        );
        for (const name of names) {
            const built = path.resolve("packages", name);
            const expected = require(path.resolve("src", name, "package.json"));
            const [packed] = JSON.parse(
                execFileSync(
                    "npm",
                    ["pack", built, "--ignore-scripts", "--json"],
                    npmOptions,
                ),
            );
            assert.equal(packed.name, expected.name);
            assert.equal(packed.version, expected.version);
            archives.push(packed.filename);
        }
        // A consumer of the core alone must be able to load every public entry.
        const standalone = path.join(directory, "standalone");
        fs.mkdirSync(standalone);
        fs.writeFileSync(
            path.join(standalone, "package.json"),
            '{"private":true}\n',
        );
        const coreArchive = archives.find((filename) =>
            /^persevie-statemanjs-\d/.test(filename),
        );
        assert.ok(coreArchive);
        execFileSync(
            "npm",
            [
                "install",
                "--offline",
                "--ignore-scripts",
                "--no-audit",
                "--no-fund",
                "--no-package-lock",
                path.join(directory, coreArchive),
            ],
            { ...npmOptions, cwd: standalone },
        );
        const coreManifest = require("../src/statemanjs/package.json");
        for (const subpath of Object.keys(coreManifest.exports)) {
            const specifier = coreManifest.name + subpath.slice(1);
            execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "-e",
                    `import {createRequire} from "node:module"; createRequire(import.meta.url)(${JSON.stringify(specifier)}); await import(${JSON.stringify(specifier)});`,
                ],
                { cwd: standalone },
            );
        }
        execFileSync(
            "npm",
            [
                "install",
                "--offline",
                "--ignore-scripts",
                "--strict-peer-deps",
                "--install-links=false",
                "--no-audit",
                "--no-fund",
                "--no-package-lock",
                ...["react", "vue", "solid-js"].map((framework) =>
                    fs.realpathSync(path.join("node_modules", framework)),
                ),
                ...archives.map((name) => path.join(directory, name)),
            ],
            npmOptions,
        );
        const load = createRequire(path.join(directory, "consumer.cjs"));
        const entryExports = {
            statemanjs: "createState",
            "statemanjs-svelte": "asSvelteStore",
        };
        for (const name of names) {
            const output = path.join(modules, "@persevie", name);
            const manifest = load("@persevie/" + name);
            const key = entryExports[name] ?? "useStatemanjs";
            assert.equal(typeof manifest[key], "function");
            const metadata = JSON.parse(
                fs.readFileSync(path.join(output, "package.json")),
            );
            if (name === "statemanjs") {
                for (const field of [
                    "dependencies",
                    "optionalDependencies",
                    "peerDependencies",
                    "bundledDependencies",
                    "bundleDependencies",
                ]) {
                    assert.deepEqual(
                        metadata[field] ?? {},
                        Array.isArray(metadata[field]) ? [] : {},
                        "Core requires zero runtime dependencies: " + field,
                    );
                }
            }
            assert.ok(fs.statSync(path.join(output, metadata.typings)).size);
            const esmCheck =
                name === "statemanjs"
                    ? `import * as api from "${metadata.name}";
                   const input = { count: 1 };
                   const owned = api.createState(input);
                   input.count = 2;
                   if (owned.get().count !== 1 || 'createBorrowedState' in api || 'asSvelteStore' in api) process.exit(1);`
                    : `import { ${key} } from "${metadata.name}"; if(typeof ${key} !== "function") process.exit(1)`;
            execFileSync(
                process.execPath,
                ["--input-type=module", "-e", esmCheck],
                { cwd: directory },
            );
        }
        // Exercise the shipped entry point from the consumer's npm installation.
        const entry = load.resolve("@persevie/statemanjs");
        for (const suite of [
            "versioned-get-contract",
            "versioned-dictionary-contract",
            "versioned-dictionary-order-contract",
            "versioned-dictionary-fields-contract",
            "versioned-dictionary-startup-contract",
            "versioned-dictionary-first-edit-contract",
            "versioned-local-structure-contract",
        ]) {
            execFileSync(
                process.execPath,
                [
                    path.join(__dirname, "package-contracts", suite + ".cjs"),
                    entry,
                ],
                { stdio: "inherit" },
            );
        }
        const tableImport = "@persevie/statemanjs/table";
        const draftLifetime = JSON.parse(
            execFileSync(
                process.execPath,
                [
                    "--expose-gc",
                    path.join(
                        __dirname,
                        "package-contracts/draft-view-lifetime.cjs",
                    ),
                    load.resolve("@persevie/statemanjs"),
                ],
                { encoding: "utf8" },
            ),
        );
        assert.ok(
            draftLifetime.trials.every(
                ({ withExpired }) => withExpired !== null,
            ),
            "A revoked draft retained a detached live branch",
        );
        const sample = load(tableImport).createTable(["count"], [{ count: 1 }]);
        sample.update((t) => t.at(0).count++);
        assert.equal(sample.at(0).count, 2);
        assert.equal(sample.snapshot(0).count, 2);
        // A failed table update restores its cells and order and notifies no one.
        const rollback = new Error("rollback");
        let tableCalls = 0;
        const stopTable = sample.subscribe(() => tableCalls++);
        assert.throws(
            () =>
                sample.update((t) => {
                    t.at(0).count = 5;
                    t.rotate(1);
                    throw rollback;
                }),
            (error) => error === rollback,
        );
        stopTable();
        assert.equal(sample.at(0).count, 2);
        assert.equal(tableCalls, 0);
        // The removed table entry points must not resolve from the installed package.
        for (const removed of [
            "/table/owned",
            "/table/versions",
            "/table/copy",
        ]) {
            const specifier = "@persevie/statemanjs" + removed;
            assert.throws(() => load.resolve(specifier), {
                code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
            });
            execFileSync(
                process.execPath,
                [
                    "--input-type=module",
                    "-e",
                    `await import(${JSON.stringify(specifier)}).then(() => process.exit(1), (error) => process.exit(error.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ? 0 : 1));`,
                ],
                { cwd: directory },
            );
        }
        const api = load("@persevie/statemanjs");
        const { createState, createComputedState } = api;
        assert.equal("createBorrowedState" in api, false);
        // The Svelte store lives in its own adapter package.
        assert.equal("asSvelteStore" in api, false);
        assert.throws(() => load("@persevie/statemanjs/statemanjs.js"), {
            code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
        });
        const input = { entry: { qty: 1 } };
        const atomic = createState(input);
        assert.equal("unwrap" in atomic, false);
        assert.equal("updateAt" in atomic, false);
        input.entry.qty = 8;
        assert.equal(atomic.get().entry.qty, 1);
        assert.equal("DEBUG" in atomic, false);
        assert.throws(() => createState(input, { ownership: "copy" }), /batch/);
        const projection = createComputedState(() => input.entry, [atomic]);
        const projected = projection.get();
        input.entry.qty = 9;
        assert.equal(projected.qty, 8);
        assert.equal(Reflect.set(projected, "qty", 0), false);
        const committed = atomic.live().entry;
        assert.throws(
            () =>
                atomic.update((draft) => {
                    draft.entry.qty++;
                    throw Error("rollback");
                }),
            /rollback/,
        );
        assert.equal(committed.qty, 1);
        assert.equal(
            atomic.update((draft) => {
                draft.entry.qty++;
            }),
            true,
        );
        assert.equal(committed.qty, 2);
        const quantity = atomic.at("entry", "qty");
        const archivedAtomic = atomic.get();
        let publishedQuantity;
        const stopQuantity = quantity.subscribe((value) => {
            publishedQuantity = value;
        });
        atomic.update((draft) => {
            draft.entry.qty++;
        });
        assert.equal(atomic.get("entry", "qty"), 3);
        assert.equal(publishedQuantity, 3);
        assert.equal(archivedAtomic.entry.qty, 2);
        assert.equal(atomic.get().entry.qty, 3);
        assert.equal(Object.isFrozen(archivedAtomic.entry), true);
        assert.equal(quantity.set(4), true);
        assert.equal(publishedQuantity, 4);
        assert.throws(
            () =>
                atomic.updateFields((write) => {
                    write(quantity, 5);
                    throw Error("abort addresses");
                }),
            /abort addresses/,
        );
        assert.equal(atomic.get("entry", "qty"), 4);
        assert.equal(
            atomic.updateFields((write) => write(quantity, 6)),
            true,
        );
        assert.equal(publishedQuantity, 6);
        assert.equal(archivedAtomic.entry.qty, 2);
        stopQuantity();
        const dense = createState({ left: [{ qty: 1 }], right: [{ qty: 2 }] });
        const oldDense = dense.get();
        dense.at("left", 0, "qty").set(9);
        const newDense = dense.get();
        assert.equal(newDense.right, oldDense.right);
        assert.equal(oldDense.left[0].qty, 1);
        assert.equal(newDense.left[0].qty, 9);
        dense.update((draft) => {
            draft.left.push({ qty: 10 });
        });
        const structuralDense = dense.get();
        assert.equal(structuralDense.right, newDense.right);
        assert.deepEqual(
            structuralDense.left.map((row) => row.qty),
            [9, 10],
        );
        assert.equal(newDense.left.length, 1);
        const consumer = [
            'import { createState, createComputedState } from "@persevie/statemanjs";',
            "const atomic = createState({ entry: { qty: 1 } });",
            "const computed = createComputedState(() => ({ qty: atomic.get().entry.qty }), [atomic]);",
            'if (computed.get().qty !== 1) throw Error("computed object");',
            "const item = atomic.live().entry;",
            "atomic.update(draft => { draft.entry.qty++; });",
            'if (item.qty !== 2 || atomic.live().entry !== item) throw Error("atomic update");',
            'const addressed = atomic.at("entry", "qty");',
            'if (atomic.get("entry", "qty")?.toFixed() !== "2") throw Error("addressed read");',
            "const versionOfAtomic = atomic.get();",
            "atomic.update(draft => { draft.entry.qty++; });",
            'if (versionOfAtomic.entry.qty !== 2 || atomic.get().entry.qty !== 3) throw Error("immutable snapshot");',
            "if (!addressed.set(4) || !atomic.updateFields(write => write(addressed, 5))) throw Error('address commit');",
            "if (atomic.get('entry', 'qty') !== 5 || versionOfAtomic.entry.qty !== 2) throw Error('address history');",
            "await Promise.resolve();",
            "atomic.at('entry', 'qty').set(6);",
            "if (atomic.get('entry','qty') !== 6 || atomic.live().entry.qty !== 6) throw Error('write after await');",
            'const native = createState({ bytes: new Uint8Array([1, 2]), when: new Date(3), view: new DataView(new ArrayBuffer(1)), map: new Map([["row", {qty: 4}]]), keys: new Set([1]) });',
            "const column = native.createSelector(value => value.bytes);",
            "const sum = column.get().reduce((n, value, i, source) => n + value + source[i], 0);",
            'if (sum !== 6 || column.get().subarray(1)[0] !== 2 || native.get().map.get("row")?.qty !== 4 || native.get().when.getTime() !== 3 || !native.get().keys.has(1)) throw Error("native protected reads");',
            "const detached = native.copy(); detached.bytes.fill(9);",
            'if (native.get().bytes.at(0) !== 1 || native.set(native.live())) throw Error("detached copy");',
            "native.update(draft => draft.bytes.fill(3));",
            'if (native.get().bytes[0] !== 3 || detached.bytes[0] !== 9) throw Error("native write isolation");',
            "const shapes = createState({ length: 1, items: [1, 2] });",
            "shapes.at('length').set(2);",
            "shapes.updateFields(write => write(shapes.at('items', 1), 4));",
            "native.at('map', {key: 'row'}, 'qty').set(7);",
            "if (shapes.get().length !== 2 || shapes.get('items', 1) !== 4 || native.get('map', {key:'row'}, 'qty') !== 7) throw Error('writable addresses');",
            'import { createTable } from "@persevie/statemanjs/table";',
            'const ready = createTable({count: new Int32Array([1]), label: ["row"]});',
            'if (!ready.every(["label", "count"], (label, n) => label === "row" && n === 1)) throw Error();',
            'const table = createTable(["count"], [{ count: 1 }]);',
            'if (ready.column("count").sum() !== 1) throw Error("sum");',
            "const previous = table.snapshot(0);",
            'if (!previous || previous.count !== 1 || !Object.isFrozen(previous)) throw Error("snapshot");',
            'const counts = table.column("count");',
            'if (counts.at(-1) !== 1) throw Error("column read");',
            "table.update(() => counts.set(0, 2));",
            'if (counts.at(0) !== 2) throw Error("column write");',
            "table.update(() => counts.set(0, 1));",
            'if (!table.every(["count"], (n, i) => n.toFixed() === "1" && i === 0)) throw Error();',
        ].join("\n");
        execFileSync(
            process.execPath,
            ["--input-type=module", "-e", consumer],
            { cwd: directory },
        );
        fs.writeFileSync(
            path.join(directory, "consumer.mts"),
            [
                consumer,
                'import {useStatemanjs as react} from "@persevie/statemanjs-react";',
                'import {useStatemanjs as vue} from "@persevie/statemanjs-vue";',
                'import {useStatemanjs as solid} from "@persevie/statemanjs-solid";',
                'import {asSvelteStore} from "@persevie/statemanjs-svelte";',
                "const reactQuantity: number = react(atomic).entry.qty;",
                "const vueQuantity: number = vue(atomic).value.entry.qty;",
                "const solidQuantity: number = solid(atomic)().entry.qty;",
                "asSvelteStore(atomic).subscribe(value => { const svelteQuantity: number = value.entry.qty; });",
                "asSvelteStore(computed).subscribe(value => { const svelteComputed: number = value.qty; });",
                "// @ts-expect-error Svelte store values are protected state",
                "asSvelteStore(atomic).subscribe(value => { value.entry.qty++; });",
                "const manualAddress: import('@persevie/statemanjs').StateAddress<number> = shapes.at('length');",
                "const watchDynamic = (...path: [string, ...string[]]) => shapes.at(...path).subscribe(() => {});",
                "shapes.updateFields(write => write<number>(shapes.at('length'), 3));",
                "// @ts-expect-error a bare address has no initial read for a UI hook",
                "react(addressed);",
                "// @ts-expect-error use get() to capture an owned state snapshot",
                "atomic.snapshot();",
                "// @ts-expect-error automatic history was removed",
                "createState(0, { transactionsLen: 2 });",
                "// @ts-expect-error the ownership switch was removed",
                'createState(0, { ownership: "copy" });',
                "// @ts-expect-error v2 has one mutable factory",
                'import { createBorrowedState } from "@persevie/statemanjs";',
                "// @ts-expect-error there are no per-write comparison options",
                "atomic.set({ entry: { qty: 3 } }, { skipComparison: true });",
                "// @ts-expect-error the address retains its numeric field type",
                "atomic.at('entry', 'qty').set('six');",
                "// @ts-expect-error asSvelteStore moved to @persevie/statemanjs-svelte",
                'import { asSvelteStore as coreSvelteStore } from "@persevie/statemanjs";',
                "// @ts-expect-error asyncAction was removed; use a plain async function",
                "void atomic.asyncAction(async () => {});",
                "// @ts-expect-error typed array elements are edited inside update",
                "native.at('bytes', 0).set(1);",
                "// @ts-expect-error a collection membership is readable via its address",
                "native.updateFields(write => write(native.at('keys', {key:1}), true));",
                "// @ts-expect-error the map size is observed but cannot be assigned",
                "native.at('map','size').set(0);",
                "// @ts-expect-error changes to array length require the draft",
                "shapes.updateFields(write => write(shapes.at('items','length'), 0));",
                "// @ts-expect-error snapshots are read-only",
                "versionOfAtomic.entry.qty = 4;",
                "// @ts-expect-error use the public copy() method",
                "atomic.unwrap();",
                "// @ts-expect-error use the public updateFields() method",
                "atomic.updateAt(() => {});",
                "// @ts-expect-error live state properties are read-only",
                "atomic.live().entry.qty = 4;",
                "// @ts-expect-error address reads are read-only",
                'atomic.get("entry")!.qty++;',
                "// @ts-expect-error subscription listeners receive protected state",
                "atomic.subscribe(value => { value.entry.qty++; });",
                "// @ts-expect-error selectors receive protected state",
                "atomic.createSelector(value => value.entry.qty++);",
                "// @ts-expect-error computed values are read-only",
                "computed.get().qty++;",
                'import { useStatemanjs as useReactState } from "@persevie/statemanjs-react";',
                "const oldSource = { get: () => ({ qty: 1 }), subscribe(_receive: (value: { qty: number }) => void) { return () => {}; } };",
                "function usePackageState() {",
                "const previous: number = useReactState(oldSource).qty;",
                "const field: number | undefined = useReactState({ get: () => atomic.get('entry', 'qty'), subscribe: addressed.subscribe });",
                "const version = useReactState(atomic);",
                "// @ts-expect-error adapter reads preserve read-only state",
                "version.entry.qty++;",
                "return [previous, field, version.entry.qty];",
                "}",
                "// @ts-expect-error byte snapshots expose no write methods",
                "native.get().bytes.fill(1);",
                "// @ts-expect-error a subarray shares protected bytes",
                "column.get().subarray()[0] = 1;",
                "// @ts-expect-error callbacks see the protected typed array",
                "column.get().forEach((_n, _i, array) => { array[0] = 1; });",
                "// @ts-expect-error a protected buffer cannot be resized",
                "native.get().bytes.buffer.resize(1);",
                "// @ts-expect-error a protected DataView has read methods only",
                "native.get().view.setUint8(0, 1);",
                "// @ts-expect-error a protected Date has read methods only",
                "native.get().when.setTime(0);",
                "// @ts-expect-error a protected Map has read methods only",
                'native.get().map.set("row", {qty: 2});',
                "// @ts-expect-error a protected Set has read methods only",
                "native.get().keys.add(2);",
                "// @ts-expect-error drafts must close synchronously",
                "atomic.update(async draft => { draft.entry.qty++; });",
                "// @ts-expect-error a conditional Promise result is also asynchronous",
                "atomic.update(draft => draft.entry.qty ? Promise.resolve() : draft.entry.qty++);",
                "// @ts-expect-error field transactions must close synchronously",
                "atomic.updateFields(async write => { write(addressed, 6); });",
                "// @ts-expect-error scalar writes use the addressed value type",
                "addressed.set('invalid');",
                "// @ts-expect-error transactional writes use the addressed value type",
                "atomic.updateFields(write => write(addressed, 'invalid'));",
                "const literals = createTable({count: [1, 2] as const});",
                'if (literals.column("count").sum() !== 3) throw Error("literal sum");',
                "interface Named { count: readonly number[]; label: readonly string[] }",
                "declare const named: Named;",
                "createTable(named).update(t => { t.at(0)!.count = 3; });",
                "const savedRows: readonly Readonly<{ count: number }>[] = [{ count: 1 }];",
                'createTable(["count"], savedRows).update(t => { t.at(0)!.count++; });',
                "// @ts-expect-error a captured row has read-only fields",
                "previous.count = 3;",
                "// @ts-expect-error widening a writable numeric column would allow strings",
                'const widened: import("@persevie/statemanjs/table").TableColumn<string | number> = counts;',
                "// @ts-expect-error a string column does not support numeric addition",
                'ready.column("label").sum();',
                "// @ts-expect-error write must match bound field",
                'ready.column("label").set(0, 3);',
                "// @ts-expect-error unknown column",
                'table.column("missing");',
                "// @ts-expect-error typed column values remain numbers",
                'ready.update(t => { t.at(0)!.count = "wrong"; });',
                "// @ts-expect-error invalid column type",
                "createTable({ data: [{x:1}] });",
                "// @ts-expect-error column map must be an object",
                "createTable(2);",
                "// @ts-expect-error unknown field",
                'table.every(["missing"], () => true);',
                "// @ts-expect-error count is a number",
                'table.update(t => { t.at(0)!.count = "a"; });',
            ].join("\n"),
        );
        execFileSync(
            process.execPath,
            [
                path.resolve(
                    path.dirname(require.resolve("typescript/package.json")),
                    "bin/tsc",
                ),
                "--strict",
                "--skipLibCheck",
                "--noEmit",
                "--target",
                "es2022",
                "--module",
                "nodenext",
                "consumer.mts",
            ],
            { cwd: directory, stdio: "inherit" },
        );
        // Guard filtered delivery against a full structuredClone on every update.
        const state = load("@persevie/statemanjs").createState({
            n: 0,
            rows: Array(1000).fill(0),
        });
        const clone = global.structuredClone;
        let copies = 0,
            calls = 0;
        try {
            global.structuredClone = (...args) => {
                copies++;
                return clone(...args);
            };
            for (let i = 0; i < 5; i++)
                state.subscribe(
                    () => {
                        calls++;
                    },
                    { properties: ["n"] },
                );
            state.update((d) => {
                d.n++;
            });
            assert.equal(calls, 5);
            assert.equal(copies, 0);
        } finally {
            global.structuredClone = clone;
        }
        const rows = load("@persevie/statemanjs").createState({
            rows: [{ n: 1 }],
        });
        const summary = rows.createSelector((s) => ({
            selection: s.rows.filter((r) => r.n > 0),
        }));
        const snapshot = summary.copy();
        assert.deepEqual(snapshot, { selection: [{ n: 1 }] });
        snapshot.selection[0].n = 5;
        assert.equal(rows.get().rows[0].n, 1);
        // renderToString schedules disposal on Node's timer queue. Keep the child
        // alive naturally until it runs; an uncaught cleanup error fails this check.
        execFileSync(
            process.execPath,
            [
                "-e",
                `
            const {renderToString}=require("solid-js/web");
            const {useStatemanjs}=require("@persevie/statemanjs-solid");
            const {createState}=require("@persevie/statemanjs");
            const state=createState(42);
            require("node:assert/strict").equal(renderToString(()=>String(useStatemanjs(state)())),"42");
            require("node:assert/strict").equal(state.getActiveSubscribersCount(),0);
        `,
            ],
            { cwd: directory, stdio: "inherit" },
        );
        // The packed Svelte adapter drives the packed core through its public subscription.
        execFileSync(
            process.execPath,
            [
                "--input-type=module",
                "-e",
                `
            import assert from "node:assert/strict";
            import { createState } from "@persevie/statemanjs";
            import { asSvelteStore } from "@persevie/statemanjs-svelte";
            const plain = createState(1);
            const seen = [];
            const stop = asSvelteStore(plain).subscribe((value) => seen.push(value));
            plain.set(2);
            assert.deepEqual(seen, [1, 2]);
            stop();
            assert.equal(plain.getActiveSubscribersCount(), 0);
            const failure = new Error("first run");
            assert.throws(() => asSvelteStore(plain).subscribe(() => { throw failure; }), (error) => error === failure);
            assert.equal(plain.getActiveSubscribersCount(), 0);
            const batched = createState(1, { batch: true });
            const doubled = [];
            const stopDoubled = asSvelteStore(batched.createSelector((n) => n * 2)).subscribe((value) => doubled.push(value));
            batched.set(2);
            batched.set(3);
            assert.deepEqual(doubled, [2]);
            await Promise.resolve();
            assert.deepEqual(doubled, [2, 6]);
            stopDoubled();
            assert.equal(batched.getActiveSubscribersCount(), 0);
        `,
            ],
            { cwd: directory, stdio: "inherit" },
        );
        console.log(
            "Verified five package entry points, declarations, Solid server cleanup and the Svelte store.",
        );
        if (process.argv[2] === "--release") {
            const version = require("../src/statemanjs/package.json").version;
            const output = path.resolve("packages", "release-" + version);
            fs.mkdirSync(output, { recursive: true });
            const hashes = {};
            for (const filename of archives) {
                const bytes = fs.readFileSync(path.join(directory, filename));
                hashes[filename] = createHash("sha256")
                    .update(bytes)
                    .digest("hex");
                fs.writeFileSync(path.join(output, filename), bytes);
            }
            fs.writeFileSync(
                path.join(output, "sha256.json"),
                JSON.stringify(hashes, null, 2) + "\n",
            );
            console.log("Prepared verified npm archives in", output);
        }
    } finally {
        fs.rmSync(directory, { recursive: true, force: true });
    }
}
check().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
