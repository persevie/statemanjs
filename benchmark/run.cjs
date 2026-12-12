"use strict";
process.env.NODE_ENV = "production";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
    readFileSync,
    writeFileSync,
    mkdirSync,
    mkdtempSync,
} = require("node:fs");
const { cpus, version } = require("node:os");
const { join, resolve } = require("node:path");
const { methods } = require("./methods.cjs");
const { names, open } = require("./stores.cjs");
const { measure, fixtures } = require("./scenario.cjs");

const { versions } = require("./versions.cjs");

const [command, first, second, third, fourth, fifth] = process.argv.slice(2);
const preload = {
    StatemanJS: () => require("../packages/statemanjs/statemanjs.js"),
    TanStack: () => require("@tanstack/store"),
    Zustand: () => [require("zustand/vanilla"), require("zustand/middleware")],
    ReduxToolkit: () => require("@reduxjs/toolkit"),
    Jotai: () => require("jotai/vanilla"),
    MobX: () => require("mobx"),
    Valtio: () => [require("valtio/vanilla"), require("valtio/vanilla/utils")],
};
function retainedHeap(input, state) {
    globalThis.applicationBenchmark = { input, state };
    global.gc();
    global.gc();
    return process.memoryUsage().heapUsed;
}
if (command === "worker") {
    preload[first]();
    console.log(
        JSON.stringify(
            measure(
                open,
                first,
                second,
                Number(third),
                fourth,
                Number(fifth),
                retainedHeap,
            ),
        ),
    );
} else {
    assert(
        command === undefined || command === "--quick",
        "Usage: pnpm benchmark [--quick]",
    );
    const pilot = command === "--quick";
    const root = resolve("benchmark-results");
    mkdirSync(root, { recursive: true });
    const directory = mkdtempSync(
        join(root, (pilot ? "quick-" : "full-") + Date.now() + "-"),
    );
    console.log("Results:", directory);
    const output = join(directory, "node.json");
    const rounds = pilot ? 1 : 6;
    const frameCount = pilot ? 2 : 6;
    assert(Number.isInteger(rounds) && rounds > 0);
    const selected = Object.keys(fixtures);
    const cases = selected.flatMap((id) => {
        const { label, profiles, count } = fixtures[id];
        return (pilot ? profiles.slice(0, 1) : profiles).map(
            ({ size, cadence }, profile) => ({
                id,
                label,
                profile,
                size,
                cadence,
                count,
            }),
        );
    });
    const files = [
        "run.cjs",
        "scenario.cjs",
        "methods.cjs",
        "fixtures.cjs",
        "upload-fixtures.cjs",
        "stores.cjs",
        "versions.cjs",
        "../pnpm-lock.yaml",
        "../packages/statemanjs/statemanjs.js",
    ];
    const hashes = Object.fromEntries(
        files.map((file) => [
            file,
            createHash("sha256")
                .update(readFileSync(join(__dirname, file)))
                .digest("hex"),
        ]),
    );
    const result = {
        environment: {
            node: process.version,
            v8: process.versions.v8,
            architecture: process.arch,
            os: version(),
            cpu: cpus()[0]?.model,
        },
        versions: versions,
        rounds,
        frameCount,
        hashes,
        scenarios: {},
    };
    for (const { id, label, profile, size, cadence, count } of cases) {
        const key = id + "/" + size + "/" + cadence;
        const samples = [];
        const scenario = { label, profile, size, cadence, count, samples };
        const choices = names.flatMap((name) =>
            methods(name, id).map((mode) => ({ name, mode })),
        );
        for (let block = 0; block < rounds; block++) {
            const order = block % 2 ? choices.toReversed() : choices;
            const shift = (block + profile) % order.length;
            samples.push(
                Object.fromEntries(
                    order
                        .slice(shift)
                        .concat(order.slice(0, shift))
                        .map(({ name, mode }) => [
                            name + "/" + mode,
                            JSON.parse(
                                execFileSync(
                                    process.execPath,
                                    [
                                        "--expose-gc",
                                        __filename,
                                        "worker",
                                        name,
                                        id,
                                        String(profile),
                                        mode,
                                        String(frameCount),
                                    ],
                                    {
                                        encoding: "utf8",
                                        timeout: 60_000,
                                        env: {
                                            ...process.env,
                                            NODE_ENV: "production",
                                        },
                                    },
                                ),
                            ),
                        ]),
                ),
            );
        }
        result.scenarios[key] = scenario;
        console.error(key, "ok");
    }
    writeFileSync(output, JSON.stringify(result) + "\n");
    execFileSync(
        process.execPath,
        [
            join(__dirname, "stress.cjs"),
            String(pilot ? 10000 : 1000000),
            join(directory, "stress.json"),
        ],
        { stdio: "inherit" },
    );
    execFileSync(
        process.execPath,
        [join(__dirname, "capabilities.cjs"), directory],
        { stdio: "inherit" },
    );
    require("./contracts.cjs")
        .checkContracts(join(directory, "contracts.json"))
        .then(() =>
            require("./browser.cjs").runBrowser(
                join(directory, "chrome.json"),
                pilot ? 1 : 6,
            ),
        )
        .then(() => require("./report.cjs").writeReport(directory))
        .catch((error) => {
            console.error(error);
            process.exitCode = 1;
        });
}
