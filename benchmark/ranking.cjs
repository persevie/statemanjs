"use strict";
const assert = require("node:assert/strict");

function medianThree(values) {
    assert.equal(values.length, 3);
    return values.sort((a, b) => a - b)[1];
}
function cycle(sample) {
    return sample.frames.reduce((total, frame) => total + frame.total, 0);
}
function qualify(rounds, lib) {
    const candidates = [];
    for (const lane of Object.keys(rounds[0]).sort()) {
        if (!lane.startsWith(lib + "/")) continue;
        const samples = rounds.map((r) => r[lane]);
        if (samples.every((s) => s.skip)) continue;
        assert(
            samples.every((s) => s.frames?.length === 6),
            lane,
        );
        const calibration = medianThree(samples.slice(0, 3).map(cycle));
        candidates.push({ lane, calibration });
    }
    assert(candidates.length, lib);
    const winner = candidates.sort((a, b) => a.calibration - b.calibration)[0];
    const tests = rounds.slice(3).map((r) => r[winner.lane]);
    return {
        ...winner,
        ms: medianThree(tests.map(cycle)),
        withSetup: medianThree(
            tests.map((s) => cycle(s) + s.setup + s.subscribe),
        ),
    };
}
function summarize(profiles, libs, metric) {
    const rows = Object.values(profiles);
    return libs
        .map((library) => {
            const times = rows.map((row) => row[library][metric]);
            const ratios = times.map(
                (time, i) => time / rows[i].TanStack[metric],
            );
            const index = ratios.every((r) => Number.isFinite(r) && r > 0)
                ? Math.exp(
                      ratios.reduce((acc, r) => acc + Math.log(r), 0) /
                          rows.length,
                  )
                : null;
            return { library, ms: times.reduce((a, b) => a + b, 0), index };
        })
        .sort((a, b) => a.ms - b.ms);
}
function rank(groups, libs) {
    const profiles = {},
        common = {};
    for (const [key, rounds] of Object.entries(groups)) {
        assert.equal(rounds.length, 6);
        const row = Object.fromEntries(
            libs.map((lib) => [lib, qualify(rounds, lib)]),
        );
        profiles[key] = row;
        if (rounds.every((r) => libs.every((lib) => r[lib + "/live"]?.frames)))
            common[key] = row;
    }
    return {
        profiles,
        common: Object.keys(common),
        all: summarize(profiles, libs, "ms"),
        previousScope: summarize(common, libs, "ms"),
        withSetup: summarize(profiles, libs, "withSetup"),
    };
}
function rankings(data) {
    const libs = Object.keys(data.node.versions);
    const node = Object.fromEntries(
        Object.entries(data.node.scenarios).map(([k, v]) => [k, v.samples]),
    );
    const chrome = Object.fromEntries(
        Object.keys(data.chrome.blocks[0]).map((k) => [
            k,
            data.chrome.blocks.map((block) => block[k]),
        ]),
    );
    return { Node: rank(node, libs), Chrome: rank(chrome, libs) };
}
module.exports = { rankings };
