"use strict";

const assert = require("node:assert/strict");
const { setImmediate: nextTurn } = require("node:timers/promises");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { resolve } = require("node:path");

const file = resolve(process.argv[2]);
const { createState } = require(file);
assert.equal(typeof global.gc, "function");

function detachedFixture(retain) {
    const state = createState({ branch: { qty: 1 }, stillHere: { qty: 2 } });
    const view = state.live ? state.live() : state.get();
    const liveBranch = new WeakRef(view.branch);
    const liveControl = new WeakRef(view.stillHere);
    const captured = { draft: undefined };
    assert.equal(
        state.update((draft) => {
            captured.draft = draft.branch;
        }),
        false,
    );
    assert.throws(() => captured.draft.qty, TypeError);
    assert.equal(
        state.update((draft) => {
            delete draft.branch;
        }),
        true,
    );
    assert.equal(Object.hasOwn(state.get(), "branch"), false);
    if (!retain) captured.draft = undefined;
    return { state, liveBranch, liveControl, captured };
}

async function waitUntilCollected(reference) {
    for (let attempt = 1; attempt <= 24; attempt++) {
        await nextTurn();
        global.gc();
        if (reference.deref() === undefined) return attempt;
    }
    return null;
}

async function observe() {
    const withDraft = detachedFixture(true);
    const withoutDraft = detachedFixture(false);
    const without = await waitUntilCollected(withoutDraft.liveBranch);
    const withExpired = await waitUntilCollected(withDraft.liveBranch);
    assert.notEqual(withDraft.captured.draft, undefined);
    assert.throws(() => withDraft.captured.draft.qty, TypeError);
    assert.equal(
        withDraft.liveControl.deref(),
        (withDraft.state.live ?? withDraft.state.get)().stillHere,
    );
    assert.equal(
        withoutDraft.liveControl.deref(),
        (withoutDraft.state.live ?? withoutDraft.state.get)().stillHere,
    );
    withDraft.captured.draft = undefined;
    const afterRelease = await waitUntilCollected(withDraft.liveBranch);
    assert.notEqual(without, null, "control branch could not be collected");
    assert.notEqual(
        afterRelease,
        null,
        "branch still pinned after dropping the draft",
    );
    assert.equal(withDraft.state.getRevision(), 1);
    assert.equal(withoutDraft.state.getRevision(), 1);
    return { without, withExpired, afterRelease };
}

(async () => {
    const trials = [];
    for (let run = 0; run < 3; run++) trials.push(await observe());
    console.log(
        JSON.stringify({
            core: createHash("sha256").update(readFileSync(file)).digest("hex"),
            node: process.version,
            platform: process.platform,
            arch: process.arch,
            attemptsPerMeasurement: 24,
            trials,
        }),
    );
})().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
