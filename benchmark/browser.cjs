"use strict";

const { createHash } = require("node:crypto");
const assert = require("node:assert/strict");
const { readFileSync, writeFileSync } = require("node:fs");
const { join, dirname } = require("node:path");
const { chromium } = require("playwright-core");

const { methods } = require("./methods.cjs");
const { names } = require("./stores.cjs");
const { fixtures } = require("./scenario.cjs");

const pageUrl = "http://localhost/benchmark";
async function isolatedPage(route) {
    await route.fulfill({
        contentType: "text/html",
        headers: {
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
        },
        body: "<!doctype html><title>Benchmark</title>",
    });
}

function readPlan(output, blocks) {
    const node = JSON.parse(
        readFileSync(join(dirname(output), "node.json"), "utf8"),
    );
    assert.equal(node.rounds, blocks);
    assert.deepEqual(node.versions, require("./versions.cjs").versions);
    for (const [file, hash] of Object.entries(node.hashes)) {
        assert(
            /^[a-zA-Z0-9-]+\.cjs$/.test(file) ||
                file === "../pnpm-lock.yaml" ||
                file === "../packages/statemanjs/statemanjs.js",
            "Unexpected benchmark input path",
        );
        const current = createHash("sha256")
            .update(readFileSync(join(__dirname, file)))
            .digest("hex");
        assert.equal(current, hash, file);
    }
    const cases = Object.entries(node.scenarios).map(([key, scenario]) => {
        const id = key.split("/")[0];
        const { profile, samples } = scenario;
        const { size, cadence } = fixtures[id].profiles[profile];
        assert.equal(key, [id, size, cadence].join("/"));
        assert.equal(samples.length, blocks);
        const expected = names
            .flatMap((name) =>
                methods(name, id).map((mode) => name + "/" + mode),
            )
            .sort();
        for (const round of samples)
            assert.deepEqual(Object.keys(round).sort(), expected, key);
        return { key, id, profile, samples };
    });
    const count = Object.values(fixtures).reduce(
        (sum, fixture) => sum + (blocks === 1 ? 1 : fixture.profiles.length),
        0,
    );
    assert.equal(cases.length, count, "Incomplete Node profile set");
    return { cases, frameCount: node.frameCount };
}

async function runBrowser(output, blocks) {
    const { cases, frameCount } = readPlan(output, blocks);
    const { rolldown } = await import("rolldown");
    const build = await rolldown({
        input: join(__dirname, "browser-entry.cjs"),
        platform: "browser",
        transform: { define: { "process.env.NODE_ENV": '"production"' } },
    });
    let code;
    try {
        const bundle = await build.generate({ format: "iife", minify: true });
        code = bundle.output[0].code;
    } finally {
        await build.close();
    }
    const result = {
        hash: createHash("sha256").update(code).digest("hex"),
        versions: require("./versions.cjs").versions,
        isolated: true,
        frameCount,
        blocks: [],
    };
    for (let i = 0; i < Number(blocks); i++) {
        const browser = await chromium.launch({
            channel: "chrome",
            chromiumSandbox: true,
        });
        result.chrome = browser.version();
        const samples = {};
        try {
            for (const { key, id, profile, samples: rounds } of cases) {
                const lane = (samples[key] = {});
                for (const [method, reference] of Object.entries(rounds[i])) {
                    const [name, mode] = method.split("/");
                    const page = await browser.newPage();
                    try {
                        await page.route(pageUrl, isolatedPage);
                        await page.goto(pageUrl);
                        await page.addScriptTag({ content: code });
                        const sample = await page.evaluate(
                            (args) => {
                                if (!window.crossOriginIsolated)
                                    throw Error(
                                        "Expected an isolated benchmark page",
                                    );
                                return window.runApplication(...args);
                            },
                            [name, id, profile, mode, frameCount],
                        );
                        assert.equal(sample.skip, reference.skip);
                        assert.equal(sample.checked, reference.checked);
                        assert.equal(sample.delivered, reference.delivered);
                        assert.equal(
                            sample.frames?.length,
                            reference.frames?.length,
                        );
                        lane[method] = sample;
                    } catch (cause) {
                        throw Error(
                            "Chrome round " +
                                (i + 1) +
                                " " +
                                key +
                                " " +
                                method,
                            { cause },
                        );
                    } finally {
                        await page.close();
                    }
                }
            }
        } finally {
            await browser.close();
        }
        result.blocks.push(samples);
        writeFileSync(output, JSON.stringify(result) + "\n");
        console.error("Chrome block", i + 1, "ok");
    }
}
module.exports = { runBrowser };
