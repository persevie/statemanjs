"use strict";

const { tune, atomRows } = require("./methods.cjs");
const fixtures = require("./fixtures.cjs");

function requireEqual(actual, expected, context) {
    if (actual !== expected) {
        if (typeof actual === "string" && actual.length > 200)
            actual = actual.slice(0, 200);
        if (typeof expected === "string" && expected.length > 200)
            expected = expected.slice(0, 200);
        throw Error(
            context +
                " expected " +
                String(expected) +
                " received " +
                String(actual),
        );
    }
}

function readAt(root, path) {
    for (const segment of path) root = root[segment];
    return root;
}

function measure(open, name, id, profile, readMode, frameCount, heap) {
    const fixture = fixtures[id];
    const skip = fixture.unsupported?.[name];
    if (skip && readMode !== "ref") return { skip };
    const { size, cadence } = fixture.profiles[profile];
    const input = fixture.make(size);
    const audit = fixture.audit ?? JSON.stringify;
    const paths = fixture.watches?.(size) ?? [];
    const selectors = paths.map((path) => (root) => readAt(root, path));
    const takeReading = (index) =>
        (index + 1) % cadence === 0 || index === fixture.count - 1;
    const traces = (() => {
        const oracle = fixture.make(size);
        return Array.from({ length: frameCount }, (_, frame) => {
            const events = Array.from({ length: fixture.count }, (_, i) =>
                fixture.event(frame * fixture.count + i, size),
            );
            const expected = [];
            const expectedNotifications = [];
            for (let i = 0; i < events.length; i++) {
                const event = events[i];
                const selector = selectors[event.index];
                const before = selector?.(oracle);
                fixture.edit(oracle, event);
                if (takeReading(i)) expected.push(fixture.read(oracle, event));
                if (selector && !Object.is(before, selector(oracle)))
                    expectedNotifications.push(event.index, selector(oracle));
            }

            return {
                events,
                expected,
                expectedNotifications,
                final: audit(oracle),
            };
        });
    })();
    const observed = [];
    const base = heap?.(input);
    const prepare = performance.now();
    let mode = fixture.replaceOnly?.includes(name) ? "replace" : "standard";
    if (name === "ReduxToolkit" && paths.length) mode = "listeners";
    if (readMode === "replace") mode = "replace";
    if (readMode === "ref") require("valtio/vanilla").ref(input);
    const state =
        readMode === "atoms"
            ? atomRows(name, input, id)
            : open(name, input, fixture, mode);
    tune(state, id, readMode, size, fixture);
    if (readMode === "ref") {
        const { ref } = require("valtio/vanilla");
        state.change = (e) => state.set(ref(fixture.replace(state.read(), e)));
    }
    const write =
        name !== "ReduxToolkit" && mode === "replace"
            ? (event) => state.set(fixture.replace(state.read(), event))
            : state.change;
    const setup = performance.now() - prepare;
    const startSubscriptions = performance.now();
    const stops = selectors.map((select, index) =>
        state.select(select, paths[index], () => {
            observed.push(
                index,
                state.readPath
                    ? state.readPath(...paths[index])
                    : select(state.read()),
            );
        }),
    );
    const subscribe = performance.now() - startSubscriptions;
    const read =
        readMode === "version" || readMode === "address"
            ? state.version
            : state.read;
    const frames = [];
    let checked = 0;
    let delivered = 0;
    for (const [frame, trace] of traces.entries()) {
        const { events, expected, expectedNotifications, final } = trace;
        const results = [];
        let readMs = 0;
        const frameStart = performance.now();
        for (let i = 0; i < events.length; i++) {
            const event = events[i];
            write(event);
            if (takeReading(i)) {
                const reading = performance.now();
                results.push(
                    state.readEvent
                        ? state.readEvent(event)
                        : fixture.read(read(), event),
                );
                readMs += performance.now() - reading;
            }
        }
        const total = performance.now() - frameStart;
        frames.push({ total, read: readMs, publishAndNotify: total - readMs });
        const context =
            name + "/" + id + "/" + size + "/" + readMode + "/" + frame;
        requireEqual(results.length, expected.length, context + " read count");
        for (let i = 0; i < expected.length; i++)
            requireEqual(results[i], expected[i], context + " reading " + i);
        requireEqual(
            observed.length,
            expectedNotifications.length,
            context + " notification count",
        );
        for (let i = 0; i < observed.length; i++)
            requireEqual(
                observed[i],
                expectedNotifications[i],
                context + " notification " + i,
            );
        requireEqual(audit(state.read()), final, context + " final state");
        checked += results.length;
        delivered += observed.length / 2;
        observed.length = 0;
    }
    const retained = heap ? heap(input, state) - base : undefined;
    for (const stop of stops) stop();
    return { setup, subscribe, frames, retained, checked, delivered };
}

module.exports = { measure, fixtures };
