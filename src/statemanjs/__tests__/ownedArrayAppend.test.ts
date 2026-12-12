import { createState } from "../index";
import { OwnedSnapshot } from "../service/ownedSnapshot";
import * as ownedGraph from "../shared/ownedGraph";

describe("transactional array append", () => {
    test("a length subscriber reads the new tail without projecting or copying the list", () => {
        const store = createState({ files: [{ name: "original" }] });
        const project = vi.spyOn(OwnedSnapshot.prototype, "read");
        const copy = vi.spyOn(ownedGraph, "cloneBacking");
        const names: (string | undefined)[] = [];
        const stop = store.at("files", "length").subscribe((length) => {
            names.push(store.get("files", length! - 1, "name"));
        });
        try {
            for (const name of ["one", "two", "three"]) {
                store.update((d) => d.files.push({ name }));
                expect(names.at(-1)).toBe(name);
            }
            expect(names).toHaveLength(3);
            expect(project).not.toHaveBeenCalled();
            expect(copy).not.toHaveBeenCalled();

            // Reading the root projects it; a mixed structural draft requires a copy.
            const saved = store.get();
            store.update((d) => d.files.push({ name: "four" }));
            expect(saved.files).toHaveLength(4);
            expect(project).toHaveBeenCalled();
            expect(copy).not.toHaveBeenCalled();
            store.update((d) => d.files.reverse());
            expect(copy).toHaveBeenCalled();
        } finally {
            stop();
            copy.mockRestore();
            project.mockRestore();
        }
    });

    test("copies a projected array once across a run of independent appends", () => {
        const store = createState([1]);
        const saved = store.get();
        const copy = vi.spyOn(ownedGraph, "cloneBacking");
        try {
            for (let i = 0; i < 32; i++) store.update((d) => d.push(i));
            expect(copy).toHaveBeenCalledTimes(1);
            expect(store.live().length).toBe(33);
            expect(saved).toEqual([1]);
        } finally {
            copy.mockRestore();
        }
    });

    test("synchronous root snapshots retain every prefix without cloning the private list", () => {
        const store = createState({ rows: [{ id: 0 }] });
        const initial = store.get();
        const live = store.live().rows;
        const history = [initial];
        store.subscribe((root) => history.push(root));
        const copy = vi.spyOn(ownedGraph, "cloneBacking");
        try {
            for (let id = 1; id <= 24; id++) {
                store.update((d) => {
                    d.rows.push({ id });
                    expect(live.length).toBe(id);
                });
            }
            expect(copy).not.toHaveBeenCalled();
            expect(live.length).toBe(25);
            expect(history).toHaveLength(25);
            history.forEach(({ rows }, i) => {
                expect(rows.length).toBe(i + 1);
                expect(rows[i].id).toBe(i);
                expect(rows[i + 1]).toBeUndefined();
                expect(rows[0]).toBe(initial.rows[0]);
                expect(Object.isFrozen(rows)).toBe(true);
            });
        } finally {
            copy.mockRestore();
        }
    });

    test("an unobserved append followed by a reorder keeps alias positions and history", () => {
        const a = { n: 1 };
        const store = createState({ rows: [a, { n: 2 }, a] });
        const saved = store.get();
        const live = store.live().rows[0];

        // No root read between these commits. The old index ends at length three.
        store.update((d) => d.rows.push(d.rows[1]));
        store.update((d) => {
            d.rows.shift();
            d.rows.reverse();
        });
        const reordered = store.get();
        expect(reordered.rows.map((r) => r.n)).toEqual([2, 1, 2]);
        expect(reordered.rows[0]).toBe(reordered.rows[2]);
        expect(store.live().rows[1]).toBe(live);
        store.update((d) => d.rows.push(d.rows[1]));
        store.at("rows", 3, "n").set(7);
        const latest = store.get();
        expect(latest.rows.map((r) => r.n)).toEqual([2, 7, 2, 7]);
        expect(latest.rows[1]).toBe(latest.rows[3]);
        expect(reordered.rows[1].n).toBe(1);
        expect(saved.rows.map((r) => r.n)).toEqual([1, 2, 1]);
    });

    test("published tails share protected rows and retain their positional history", () => {
        const first = { sent: 1 };
        const rows = [first, { sent: 2 }];
        const store = createState({ rows, alias: rows });
        const old = store.get();
        const live = store.live().rows[0];
        const events: (typeof old)[] = [];
        store.subscribe((root) => events.push(root));

        store.update((d) => d.rows.push(d.rows[0]));
        store.update((d) => d.rows.push({ sent: 4 }));
        store.at("rows", 0, "sent").set(7);
        expect(events).toHaveLength(3);
        for (const root of [old, ...events]) {
            expect(root.alias).toBe(root.rows);
            expect(Object.isFrozen(root.rows)).toBe(true);
        }
        expect(events[0].rows[2]).toBe(old.rows[0]);
        expect(events[1].rows[0]).toBe(events[1].rows[2]);
        expect(events[2].rows[0]).toBe(events[2].rows[2]);
        expect(events.map((r) => r.rows.map((f) => f.sent))).toEqual([
            [1, 2, 1],
            [1, 2, 1, 4],
            [7, 2, 7, 4],
        ]);
        expect(Reflect.set(events[1].rows, "2", { sent: 8 })).toBe(false);
        expect(Reflect.set(events[1].rows[0], "sent", 8)).toBe(false);
        expect(live.sent).toBe(7);
        expect(old.rows.map((f) => f.sent)).toEqual([1, 2]);
    });

    test("unobserved edits, failed appends and cyclic tails preserve snapshots", () => {
        type Item = { n: number; back?: Item[] };
        const store = createState({ rows: [{ n: 1 }] as Item[] });
        const initial = store.get();
        store.update((d) => d.rows.push({ n: 2 }));
        const second = store.get();
        expect(() =>
            store.update((d) => {
                d.rows.push({ n: 99 });
                throw Error("rollback");
            }),
        ).toThrow("rollback");
        expect(store.get()).toBe(second);
        store.update((d) => {
            d.rows[0].n = 9;
        });
        store.update((d) => d.rows.push({ n: 3 }));
        expect(store.get().rows.map((r) => r.n)).toEqual([9, 2, 3]);
        store.update((d) => d.rows.push({ n: 4, back: d.rows }));
        const cycle = store.get();
        expect(cycle.rows[3].back).toBe(cycle.rows);
        store.update((d) => {
            d.rows.shift();
            d.rows.push({ n: 5 });
        });
        expect(store.get().rows.map((r) => r.n)).toEqual([2, 3, 4, 5]);
        expect(cycle.rows[3].back?.[0].n).toBe(9);
        expect(initial.rows[0].n).toBe(1);
        expect(second.rows.map((r) => r.n)).toEqual([1, 2]);
    });

    test("an overflowing push rolls back the full update", () => {
        const store = createState([1]);
        const onChange = vi.fn();
        store.subscribe(onChange);
        expect(() =>
            store.update((d) => {
                d.length = 0xffffffff;
                d.push(2);
            }),
        ).toThrow(RangeError);
        expect(store.live().length).toBe(1);
        expect(onChange).not.toHaveBeenCalled();
    });

    test("commits an owned slot once and isolates reads and failed drafts", () => {
        const store = createState({ rows: [{ id: 1 }] });
        const rows = store.live().rows;
        const previous = store.get("rows");
        const root = vi.fn();
        const field = vi.fn();
        store.subscribe(root);
        store.at("rows", 1, "id").subscribe(field);
        const input = { id: 2 };

        expect(() =>
            store.update((draft) => {
                expect(draft.rows.push(input)).toBe(2);
                expect(rows.length).toBe(1);
                expect(store.get().rows).toHaveLength(1);
                throw Error("cancel");
            }),
        ).toThrow("cancel");
        expect(field).not.toHaveBeenCalled();
        expect(root).not.toHaveBeenCalled();

        store.update((draft) => {
            draft.rows[draft.rows.length] = input;
        });
        input.id = 99;
        expect(root).toHaveBeenCalledTimes(1);
        expect(field.mock.calls).toEqual([[2]]);
        expect(previous).toEqual([{ id: 1 }]);
        expect(rows[1].id).toBe(2);
        expect(() => Reflect.set(rows[1], "id", 3)).toThrow(TypeError);
    });

    test("fallback preserves draft reads, aliases and net-zero edits", () => {
        const store = createState([{ n: 1 }]);
        const original = store.live()[0];
        expect(
            store.update((d) => {
                d.push(d[0]);
                expect(Reflect.ownKeys(d)).toEqual(["0", "1", "length"]);
                expect(d[1]).toBe(d[0]);
                d.pop();
            }),
        ).toBe(false);
        store.update((d) => {
            d.push(d[0], { n: 2 });
            d[0].n = 3;
        });
        expect(store.live()[1]).toBe(original);
        expect(store.get().map((r) => r.n)).toEqual([3, 3, 2]);
    });

    test("invalidates forwarded live indices and rebinds derived and filtered reads", () => {
        const store = createState([{ n: 1 }, { n: 2 }]);
        const rows = store.live();
        for (let i = 0; i < 4; i++) expect(rows[0].n + rows[1].n).toBe(3);
        store.update((d) => d.push({ n: 3 }));
        expect(rows.length).toBe(3);
        expect(rows[2].n).toBe(3);
        const total = store.sumBy("n");
        expect(total.get()).toBe(6);
        const changed = vi.fn();
        store.subscribe(changed, { properties: ["3.n"] });
        store.update((d) => d.push({ n: 4 }));
        expect(changed).toHaveBeenCalledTimes(1);
        expect(total.get()).toBe(10);
        expect(changed.mock.calls[0][0][3].n).toBe(4);
    });

    test("preserves sparse indices, hidden fields and null array prototypes", () => {
        const input = new Array<number>(3);
        Object.setPrototypeOf(input, null);
        const marker = Symbol("marker");
        Object.defineProperty(input, marker, { value: 7 });
        const store = createState(input);
        store.update((d) => {
            d[3] = 9;
        });
        expect(store.live().length).toBe(4);
        expect(Reflect.ownKeys(store.live())).toEqual(["3", "length", marker]);
        expect(Object.getPrototypeOf(store.live())).toBe(null);
        expect(
            Object.getOwnPropertyDescriptor(store.live(), marker)?.enumerable,
        ).toBe(false);
        expect(store.get(3)).toBe(9);
    });

    test("leaves a retained version intact after later unobserved appends", () => {
        const store = createState([1]);
        const first = store.get();
        store.update((d) => d.push(2));
        store.update((d) => d.push(3));
        const latest = store.get();
        expect(first).toEqual([1]);
        expect(latest).toEqual([1, 2, 3]);
        expect(Object.isFrozen(latest)).toBe(true);
        expect(() =>
            store.update((d) => {
                d.push(4);
                d.length = -1;
            }),
        ).toThrow(RangeError);
        expect(store.get()).toBe(latest);
    });
});
