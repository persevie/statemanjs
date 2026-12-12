"use strict";

const assert = require("node:assert/strict");
const {
    readFileSync,
    writeFileSync,
    renameSync,
    existsSync,
} = require("node:fs");
const { join, resolve, dirname, basename } = require("node:path");

function writeReport(directory) {
    const data = {};
    for (const name of ["node", "chrome", "contracts", "stress"])
        data[name] = JSON.parse(
            readFileSync(join(directory, name + ".json"), "utf8"),
        );
    const capabilities = join(directory, "capabilities.json");
    if (existsSync(capabilities))
        data.capabilities = JSON.parse(readFileSync(capabilities, "utf8"));
    if (
        !Object.keys(data.node.scenarios).length ||
        !data.chrome.blocks.length ||
        !Object.keys(data.contracts.types).length ||
        !data.stress.pointSamplesMs.length
    )
        throw Error("The benchmark results are incomplete");
    if (data.chrome.frameCount !== undefined) {
        assert.equal(data.chrome.frameCount, data.node.frameCount);
        assert.equal(data.chrome.blocks.length, data.node.rounds);
        for (const block of data.chrome.blocks)
            assert.deepEqual(
                Object.keys(block),
                Object.keys(data.node.scenarios),
                "Chrome and Node profile sets differ",
            );
    }
    if (data.node.hashes?.["methods.cjs"] && data.node.rounds === 6) {
        data.ranking = require("./ranking.cjs").rankings(data);
        writeFileSync(
            join(directory, "ranking.json"),
            JSON.stringify(data.ranking, null, 2) + "\n",
        );
    }
    data.summary = require("./summary.cjs").summarize(data);
    // Prevent even a fixture containing a literal closing script tag from escaping the data block.
    const payload = JSON.stringify(data).replaceAll("<", "\\u003c");
    const html = readFileSync(
        join(__dirname, "report.template"),
        "utf8",
    ).replace("<!-- BENCHMARK_DATA -->", () => payload);
    const output = join(directory, "index.html");
    writeFileSync(output, html);
    const parent = dirname(directory);
    // Only a full run is a result worth pointing at; a quick run is a smoke check.
    if (
        basename(directory).startsWith("full-") &&
        parent === resolve(__dirname, "../benchmark-results")
    ) {
        const latest = join(parent, "latest.html");
        const temporary = latest + "." + process.pid + ".tmp";
        writeFileSync(temporary, html);
        renameSync(temporary, latest);
    }
    console.log("HTML:", output);
}

if (require.main === module) {
    if (process.argv.length !== 3)
        throw Error("Usage: node benchmark/report.cjs <result-directory>");
    writeReport(resolve(process.argv[2]));
}
module.exports = { writeReport };
