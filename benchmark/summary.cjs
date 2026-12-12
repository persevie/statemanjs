"use strict";
// Derives the report's top sections from the saved result files. Every number in
// those sections comes from here; the template only formats it.
const assert = require("node:assert/strict");

const SUBJECT = "StatemanJS";
// A profile is listed as a collapse when a rival needs more than this many times
// StatemanJS's cycle. One order of magnitude separates a different growth rate
// from the 2–15x constant-factor gaps seen in ordinary profiles.
const COLLAPSE_RATIO = 10;
const CORE = ["inputIsolated", "readsProtected", "rollback", "notifications"];
const COLUMNS = [
    {
        id: "inputIsolated",
        title: "Input isolated",
        rule: "The store kept its value after outside code wrote to the object passed in. Cases: capabilities inputIsolated in every trial. Probe: contracts afterExternal = 1.",
    },
    {
        id: "readsProtected",
        title: "Reads protected",
        rule: "A write through a returned read did not change the store. Cases (the read each case uses, a snapshot for Valtio): capabilities publicProtected in every trial. Probe (the default read): contracts afterPublicWrite = 3.",
    },
    {
        id: "rollback",
        title: "Rollback on error",
        rule: "After an edit that throws, the value is unchanged and no subscriber ran: capabilities rollback in every trial. abortMode beforeSet means the library has no draft edit, so the error is raised before anything is written.",
    },
    {
        id: "notifications",
        title: "Consistent notifications",
        rule: "The sum over all three cases of the per-case maximum of missing, extra, inconsistent, wrong and afterStop is zero.",
    },
    {
        id: "history",
        title: "Saved version intact",
        rule: "A value read before a publish is unchanged after it. Cases: capabilities history in every trial. Probe (the default read): contracts previousAfterCommit equals afterExternal.",
    },
    {
        id: "typedArrays",
        title: "Typed array in a read protected",
        rule: "A write to a Float64Array element through a read did not change the store: contracts typedAfterWrite = 2.",
    },
    {
        id: "live",
        title: "Live read follows publish",
        rule: "A separate live read taken before a publish shows the new value: contracts liveAfterCommit = 3. A dash means the library's adapter has no separate live read.",
    },
];

function median(values) {
    assert.ok(values.length);
    const s = values.toSorted((a, b) => a - b),
        mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function cell(pass, text) {
    return { pass, text };
}
// Agreement of the case trials (the read each case uses) with the contract probe
// (the default read). Disagreement is shown, not resolved.
function twoReads(cases, probe) {
    if (cases === null) return cell(probe ? "yes" : "no", probe ? "yes" : "no");
    if (cases === probe)
        return cell(cases ? "yes" : "no", cases ? "yes" : "no");
    return cell(
        "partial",
        "case read: " +
            (cases ? "yes" : "no") +
            " · default read: " +
            (probe ? "yes" : "no"),
    );
}
function guaranteeRow(library, data) {
    const probe = data.contracts.guarantees[library];
    const workflows = data.capabilities?.workflows;
    const trials = workflows
        ? Object.values(workflows).flatMap((w) => w.samples[library])
        : null;
    const all = (key) => (trials ? trials.every((t) => t[key]) : null);
    const row = {
        inputIsolated: twoReads(
            all("inputIsolated"),
            probe.afterExternal === 1,
        ),
        readsProtected: twoReads(
            all("publicProtected"),
            probe.afterPublicWrite === 3,
        ),
        history: twoReads(
            all("history"),
            probe.previousAfterCommit === probe.afterExternal,
        ),
        typedArrays:
            probe.typedAfterWrite === 2
                ? cell("yes", "yes")
                : cell("no", "no · element became " + probe.typedAfterWrite),
        live:
            probe.liveAfterCommit === undefined
                ? cell(null, "—")
                : probe.liveAfterCommit === 3
                  ? cell("yes", "yes")
                  : cell("no", "no"),
    };
    if (!trials) {
        row.rollback = cell(null, "not measured");
        row.notifications = cell(null, "not measured");
        return row;
    }
    const modes = new Set(trials.map((t) => t.abortMode));
    assert.equal(modes.size, 1, library + " abortMode differs between trials");
    if (!all("rollback"))
        row.rollback = cell(
            "no",
            "no · failed edit kept, " +
                Math.max(...trials.map((t) => t.failedCalls)) +
                " notification",
        );
    else
        row.rollback = modes.has("draft")
            ? cell("yes", "yes · inside the edit")
            : cell("partial", "only an error before the write");
    const faults = [];
    for (const [id, w] of Object.entries(workflows))
        for (const key of [
            "missing",
            "extra",
            "inconsistent",
            "wrong",
            "afterStop",
        ]) {
            const worst = Math.max(...w.samples[library].map((t) => t[key]));
            if (worst) faults.push(worst + " " + key + " (" + id + ")");
        }
    row.notifications = faults.length
        ? cell("no", "no · " + faults.join(", "))
        : cell("yes", "yes");
    return row;
}

function sizeGroups(keys) {
    const sizes = new Map();
    for (const key of keys) {
        const [id, size] = key.split("/");
        (sizes.get(id) ?? sizes.set(id, new Set()).get(id)).add(+size);
    }
    // Sizes are only comparable inside one workload (rows, fields, bytes, depth),
    // so a profile is grouped by its size rank within its workload. A workload with
    // a single size belongs to the largest group.
    return Object.fromEntries(
        keys.map((key) => {
            const [id, size] = key.split("/");
            const ordered = [...sizes.get(id)].sort((a, b) => a - b);
            const rank = ordered.indexOf(+size);
            const group =
                rank === ordered.length - 1
                    ? "largest"
                    : rank === 0
                      ? "smallest"
                      : "middle";
            return [key, group];
        }),
    );
}

function engineSummary(ranking, libraries, peers, unprotected, data) {
    const keys = Object.keys(ranking.profiles);
    const ms = (key, lib) => ranking.profiles[key][lib].ms;
    const edits = (key) =>
        data.node.frameCount * data.node.scenarios[key].count;
    const peerResults = peers.map((peer) => {
        const rows = keys.map((key) => ({
            key,
            subject: ms(key, SUBJECT),
            peer: ms(key, peer),
            ratio: ms(key, peer) / ms(key, SUBJECT),
        }));
        const ratios = rows.map((r) => r.ratio);
        return {
            library: peer,
            profiles: keys.length,
            subjectFaster: rows.filter((r) => r.subject < r.peer).length,
            peerFaster: rows.filter((r) => r.peer < r.subject).length,
            medianRatio: median(ratios),
            minRatio: Math.min(...ratios),
            maxRatio: Math.max(...ratios),
            peerFasterProfiles: rows.filter((r) => r.peer < r.subject),
        };
    });
    const groups = sizeGroups(keys);
    const cost = keys.map((key) => {
        const fastest = unprotected.toSorted(
            (a, b) => ms(key, a) - ms(key, b),
        )[0];
        return {
            key,
            group: groups[key],
            edits: edits(key),
            subject: ms(key, SUBJECT),
            library: fastest,
            other: ms(key, fastest),
            ratio: ms(key, SUBJECT) / ms(key, fastest),
            difference: ms(key, SUBJECT) - ms(key, fastest),
        };
    });
    // Older results with one or two sizes per workload have no middle group.
    const costGroups = ["smallest", "middle", "largest"]
        .filter((group) => cost.some((r) => r.group === group))
        .map((group) => {
            const rows = cost.filter((r) => r.group === group);
            return {
                group,
                profiles: rows.length,
                subjectFaster: rows.filter((r) => r.difference < 0).length,
                medianRatio: median(rows.map((r) => r.ratio)),
                maxRatio: Math.max(...rows.map((r) => r.ratio)),
                medianDifference: median(rows.map((r) => r.difference)),
                maxDifference: Math.max(...rows.map((r) => r.difference)),
            };
        });
    const rivals = libraries.filter((lib) => lib !== SUBJECT);
    const collapse = [];
    for (const key of keys) {
        const subject = ms(key, SUBJECT);
        const byTime = rivals.toSorted((a, b) => ms(key, a) - ms(key, b));
        const worst = byTime.at(-1);
        const medianRival = median(rivals.map((lib) => ms(key, lib)));
        const fastest = [SUBJECT, ...rivals].toSorted(
            (a, b) => ms(key, a) - ms(key, b),
        )[0];
        if (
            medianRival / subject <= COLLAPSE_RATIO &&
            ms(key, worst) / subject <= COLLAPSE_RATIO
        )
            continue;
        collapse.push({
            key,
            subject,
            medianRival,
            medianRatio: medianRival / subject,
            worst,
            worstRatio: ms(key, worst) / subject,
            fastest,
            subjectToFastest: subject / ms(key, fastest),
            typical: medianRival / subject > COLLAPSE_RATIO,
        });
    }
    collapse.sort((a, b) => b.worstRatio - a.worstRatio);
    const typicalKeys = new Set(
        collapse.filter((r) => r.typical).map((r) => r.key),
    );
    const places = Object.fromEntries(
        libraries.map((lib) => [lib, libraries.map(() => 0)]),
    );
    const placeLists = Object.fromEntries(libraries.map((lib) => [lib, []]));
    for (const key of keys)
        libraries
            .toSorted((a, b) => ms(key, a) - ms(key, b))
            .forEach((lib, i) => {
                places[lib][i]++;
                placeLists[lib].push(i + 1);
            });
    const sums = ranking.all.map(({ library, ms: sum }) => {
        const without = keys
            .filter((key) => !typicalKeys.has(key))
            .reduce((total, key) => total + ms(key, library), 0);
        return {
            library,
            sum,
            withoutCollapse: without,
            collapseShare: (sum - without) / sum,
            places: places[library],
            medianPlace: median(placeLists[library]),
        };
    });
    const withoutOrder = sums
        .toSorted((a, b) => a.withoutCollapse - b.withoutCollapse)
        .map((r) => r.library);
    for (const row of sums)
        row.withoutCollapseRank = withoutOrder.indexOf(row.library) + 1;
    return {
        profiles: keys.length,
        peers: peerResults,
        cost,
        costGroups,
        collapse,
        collapseProfiles: [...typicalKeys],
        sums,
    };
}

function summarize(data) {
    const libraries = Object.keys(data.contracts.versions);
    assert.ok(libraries.includes(SUBJECT));
    const rows = Object.fromEntries(
        libraries.map((lib) => [lib, guaranteeRow(lib, data)]),
    );
    const complete = (lib) => CORE.every((id) => rows[lib][id].pass === "yes");
    assert.ok(complete(SUBJECT) || !data.capabilities, "StatemanJS core");
    const peers = data.capabilities
        ? libraries.filter((lib) => lib !== SUBJECT && complete(lib))
        : [];
    const unprotected = data.capabilities
        ? libraries.filter((lib) => !complete(lib))
        : [];
    const summary = {
        subject: SUBJECT,
        collapseRatio: COLLAPSE_RATIO,
        core: CORE,
        columns: COLUMNS,
        libraries,
        guarantees: rows,
        peers,
        unprotected,
        engines: null,
    };
    if (data.ranking && data.capabilities)
        summary.engines = Object.fromEntries(
            ["Node", "Chrome"].map((engine) => [
                engine,
                engineSummary(
                    data.ranking[engine],
                    libraries,
                    peers,
                    unprotected,
                    data,
                ),
            ]),
        );
    return summary;
}
module.exports = { summarize };
