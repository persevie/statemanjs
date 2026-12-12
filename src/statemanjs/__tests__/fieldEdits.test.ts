/** @jest-environment node */
/* eslint-disable @typescript-eslint/no-explicit-any -- generated edit sequences have no static shape. */
import { createState } from "../index";

// An update whose only write replaces one scalar slot
// commits it in place, unless a published snapshot froze the backing.

const clone = (value: unknown) => structuredClone(value);

// Applies the same edits to the store and to an independent plain model. Every
// kept snapshot must keep the model value it was read with.
function checkHistory(
    initial: any,
    edits: ((draft: any) => void)[],
    readAfter: (step: number) => boolean,
) {
    const store = createState<any>(clone(initial));
    const model = clone(initial);
    const kept: [any, any][] = [[store.get(), clone(model)]];
    edits.forEach((edit, step) => {
        store.update(edit);
        edit(model);
        if (readAfter(step)) kept.push([store.get(), clone(model)]);
    });
    kept.push([store.get(), clone(model)]);
    for (const [snapshot, expected] of kept) {
        expect(snapshot).toEqual(expected);
        expect(Object.isFrozen(snapshot)).toBe(true);
    }
    expect(store.live()).toEqual(model);
}

describe("in-place scalar edits keep earlier snapshots", () => {
    const reads = [
        (_: number) => false,
        (_: number) => true,
        (step: number) => step % 3 === 1,
    ];

    test.each(reads.map((read, i) => [i, read]))(
        "record fields (read pattern %i)",
        (_, read) => {
            const edits = Array.from(
                { length: 12 },
                (_, i) => (d: any) =>
                    i % 3 === 0
                        ? (d.count = i)
                        : i % 3 === 1
                          ? (d.user.profile.age = i)
                          : (d.user.name = "n" + i),
            );
            checkHistory(
                { count: 0, user: { name: "a", profile: { age: 1 } } },
                edits,
                read,
            );
        },
    );

    test.each(reads.map((read, i) => [i, read]))(
        "an array of scalar records and an array of scalars (read pattern %i)",
        (_, read) => {
            const edits = Array.from(
                { length: 16 },
                (_, i) => (d: any) =>
                    i % 2
                        ? (d.rows[i % 4].done = !d.rows[i % 4].done)
                        : (d.list[i % 3] = i),
            );
            checkHistory(
                {
                    rows: Array.from({ length: 4 }, (_, id) => ({
                        id,
                        done: false,
                    })),
                    list: [1, 2, 3],
                },
                edits,
                read,
            );
        },
    );

    test.each(reads.map((read, i) => [i, read]))(
        "a dictionary of rows and a scalar dictionary (read pattern %i)",
        (_, read) => {
            const keys = ["a", "b", "c", "d"];
            const edits = Array.from(
                { length: 16 },
                (_, i) => (d: any) =>
                    i % 2
                        ? (d.records[keys[i % 4]].text = "t" + i)
                        : (d.counts[keys[i % 4]] = i),
            );
            checkHistory(
                {
                    records: Object.fromEntries(
                        keys.map((k) => [k, { text: k, enabled: true }]),
                    ),
                    counts: Object.fromEntries(keys.map((k) => [k, 0])),
                },
                edits,
                read,
            );
        },
    );

    test("path reads and address observers see each in-place edit once", () => {
        const store = createState({ user: { profile: { age: 1 } }, n: 0 });
        const seen: (number | undefined)[] = [];
        const roots: number[] = [];
        store.at("user", "profile", "age").subscribe((v) => seen.push(v));
        store.subscribe((v) => roots.push(v.user.profile.age));
        const before = store.get("user", "profile");
        for (let i = 2; i < 5; i++)
            store.update((d) => {
                d.user.profile.age = i;
            });
        expect(before).toEqual({ age: 1 });
        expect(store.get("user", "profile")).toEqual({ age: 4 });
        expect(seen).toEqual([2, 3, 4]);
        expect(roots).toEqual([2, 3, 4]);
    });
});

test("an exception after a pending scalar edit leaves no trace", () => {
    const store = createState({ row: { n: 1 }, list: [1, 2] });
    const snapshot = store.get();
    const calls: unknown[] = [];
    store.subscribe((v) => calls.push(v));
    store.at("row", "n").subscribe((v) => calls.push(v));
    for (const edit of [(d: any) => (d.row.n = 2), (d: any) => (d.list[1] = 5)])
        expect(() =>
            store.update((d) => {
                edit(d);
                throw Error("cancel");
            }),
        ).toThrow("cancel");
    expect(store.get()).toBe(snapshot);
    expect(store.live()).toEqual({ row: { n: 1 }, list: [1, 2] });
    expect(calls).toEqual([]);
});

test("later accesses to the edited node in the same update see the pending value", () => {
    const store = createState({ row: { n: 0, m: 0 }, other: { n: 0 } });
    let calls = 0;
    store.subscribe(() => calls++);
    expect(
        store.update((d) => {
            d.row.n = 1;
            d.row.n = 0;
        }),
    ).toBe(false);
    expect(calls).toBe(0);
    store.update((d) => {
        d.row.n = 5;
        expect(d.row.n).toBe(5);
        expect({ ...d.row }).toEqual({ n: 5, m: 0 });
        d.row.m = d.row.n + 1;
        d.other.n = 7;
    });
    expect(store.get()).toEqual({ row: { n: 5, m: 6 }, other: { n: 7 } });
    expect(calls).toBe(1);
});
