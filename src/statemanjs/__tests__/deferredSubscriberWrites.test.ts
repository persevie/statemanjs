/** @jest-environment node */
import { createComputedState, createState } from "../index";

// A write made while its store notifies commits at once and returns its
// result; its publication waits until the delivery in progress ends.
// Subscriber errors are swallowed by the delivery, so subscribers record what
// they see and the tests check outside.

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("a subscriber write commits at once", () => {
    test("set, update, updateFields and an address write return their results and are visible", () => {
        const store = createState({ a: 0, b: 0, c: 0, d: 0 });
        const c = store.at("c");
        const d = store.at("d");
        const returned: unknown[] = [];
        const read: string[] = [];
        const show = () => {
            const v = store.get();
            return `${v.a}${v.b}${v.c}${v.d}`;
        };
        store.subscribe((value) => {
            if (value.a !== 1 || value.b !== 0) return;
            returned.push(store.set({ a: 1, b: 1, c: 0, d: 0 }));
            read.push(show());
            returned.push(
                store.update((draft) => {
                    draft.b = 2;
                }),
            );
            read.push(show(), String(store.live().b));
            returned.push(store.updateFields((write) => write(c, 3)));
            read.push(show());
            returned.push(d.set(4));
            read.push(show());
            returned.push(d.set(4));
            returned.push(store.update(() => {}));
        });
        expect(store.set({ a: 1, b: 0, c: 0, d: 0 })).toBe(true);
        expect(returned).toEqual([true, true, true, true, false, false]);
        expect(read).toEqual(["1100", "1200", "2", "1230", "1234"]);
        expect(show()).toBe("1234");
    });

    test("an invalid write throws to the subscriber and leaves the state as it was", () => {
        const store = createState({ n: 0, rows: [{ qty: 1 }] });
        const qty = store.at("rows", 0, "qty");
        const errors: string[] = [];
        store.subscribe((value) => {
            if (value.n !== 1) return;
            for (const write of [
                () => store.set(((): void => {}) as never),
                () => qty.set({} as never),
                () =>
                    store.update(() => {
                        throw new Error("abort");
                    }),
            ])
                try {
                    write();
                } catch (error) {
                    errors.push((error as Error).message);
                }
        });
        store.set({ n: 1, rows: [{ qty: 1 }] });
        expect(errors).toHaveLength(3);
        expect(errors[2]).toBe("abort");
        expect(store.get()).toEqual({ n: 1, rows: [{ qty: 1 }] });
    });

    test("a write from inside update or updateFields throws", () => {
        const store = createState({ n: 0 });
        const n = store.at("n");
        const errors: string[] = [];
        store.subscribe(() => {
            for (const write of [
                () => store.update(() => store.set({ n: 9 })),
                () => store.updateFields(() => n.set(9)),
            ])
                try {
                    write();
                } catch (error) {
                    errors.push((error as Error).message);
                }
        });
        expect(() => store.update(() => store.set({ n: 9 }))).toThrow(
            "Cannot write during an update",
        );
        store.set({ n: 1 });
        expect(errors).toEqual([
            "Cannot write during an update",
            "Cannot write during an update",
        ]);
        expect(store.get().n).toBe(1);
    });

    test("a write to another store publishes at once", () => {
        const source = createState(0);
        const target = createState(0);
        const log: string[] = [];
        target.subscribe((v) => log.push(`target ${v}`));
        source.subscribe((v) => {
            log.push(`source ${v}`);
            log.push(`returned ${target.set(v * 10)}`);
        });
        source.subscribe((v) => log.push(`late source ${v}`));
        source.set(1);
        expect(log).toEqual([
            "source 1",
            "target 10",
            "returned true",
            "late source 1",
        ]);
    });
});

describe("the delivery in progress keeps its version", () => {
    for (const writer of [0, 1, 2])
        test(`root subscribers receive every version in order when subscriber ${writer} writes`, () => {
            const store = createState({ n: 0 });
            const seen: number[][] = [[], [], []];
            const snapshots: unknown[] = [];
            for (let index = 0; index < 3; index++)
                store.subscribe((value) => {
                    seen[index].push(value.n);
                    if (value.n === 1) snapshots.push(value);
                    if (index === writer && value.n === 1) store.set({ n: 2 });
                });
            store.set({ n: 1 });
            expect(seen).toEqual([
                [1, 2],
                [1, 2],
                [1, 2],
            ]);
            // Every subscriber received the same frozen version 1.
            expect(new Set(snapshots).size).toBe(1);
            expect(store.get().n).toBe(2);
        });

    test("a subscriber write is published after every subscriber received the current version", () => {
        const store = createState({ n: 0 });
        const log: string[] = [];
        const stop = store.subscribe((value) => {
            log.push(`writer ${value.n}`);
            if (value.n === 1) store.set({ n: 2 });
        });
        store.subscribe((value) => log.push(`ordinary ${value.n}`));
        store.set({ n: 1 });
        stop();
        expect(log).toEqual([
            "writer 1",
            "ordinary 1",
            "writer 2",
            "ordinary 2",
        ]);
    });

    test("versions are published in commit order across a chain", () => {
        const store = createState(0);
        const log: string[] = [];
        let returned = 0;
        store.subscribe((v) => {
            log.push(`a${v}`);
            if (v < 4) store.set(v + 1);
        });
        store.subscribe((v) => {
            log.push(`b${v}`);
            if (v === 2) store.set(10);
        });
        returned = Number(store.set(1));
        // All publications are delivered before the outer write returns.
        expect(returned).toBe(1);
        expect(log).toEqual([
            "a1",
            "b1",
            "a2",
            "b2",
            "a3",
            "b3",
            // 10 was committed before the write made on seeing 3.
            "a10",
            "b10",
            "a4",
            "b4",
        ]);
        expect(store.get()).toBe(4);
    });

    test("properties filters see each version with its own changed paths", () => {
        const store = createState({ a: 0, b: 0 });
        const log: string[] = [];
        store.subscribe(
            (v) => {
                log.push(`a-filter ${v.a}${v.b}`);
                if (v.b === 0)
                    store.update((d) => {
                        d.b = 1;
                    });
            },
            { properties: ["a"] },
        );
        store.subscribe((v) => log.push(`all ${v.a}${v.b}`));
        store.subscribe((v) => log.push(`b-filter ${v.a}${v.b}`), {
            properties: ["b"],
        });
        store.update((d) => {
            d.a = 1;
        });
        expect(log).toEqual(["a-filter 10", "all 10", "all 11", "b-filter 11"]);
    });

    test("notifyCondition receives the version of its delivery", () => {
        const store = createState({ n: 0 });
        const conditions: number[] = [];
        const seen: number[] = [];
        store.subscribe(
            (v) => {
                if (v.n === 1) store.set({ n: 2 });
            },
            {
                notifyCondition: (v) => {
                    conditions.push(v.n);
                    return true;
                },
            },
        );
        store.subscribe((v) => seen.push(v.n), {
            notifyCondition: (v) => {
                conditions.push(v.n);
                return true;
            },
        });
        store.set({ n: 1 });
        expect(conditions).toEqual([1, 1, 2, 2]);
        expect(seen).toEqual([1, 2]);
    });

    test("address listeners of a scalar receive every version in order", () => {
        const store = createState({ qty: 0 });
        const qty = store.at("qty");
        const seen: number[][] = [[], []];
        qty.subscribe((v) => {
            seen[0].push(v as number);
            if (v === 1) qty.set(2);
        });
        qty.subscribe((v) => seen[1].push(v as number));
        qty.set(1);
        expect(seen).toEqual([
            [1, 2],
            [1, 2],
        ]);
    });

    test("two writes by one subscriber publish both versions", () => {
        const store = createState({ qty: 0 });
        const qty = store.at("qty");
        const root: number[] = [];
        const address: number[] = [];
        store.subscribe((v) => {
            root.push(v.qty);
            if (v.qty === 1) {
                qty.set(2);
                qty.set(3);
            }
        });
        qty.subscribe((v) => address.push(v as number));
        qty.set(1);
        expect(root).toEqual([1, 2, 3]);
        expect(address).toEqual([1, 2, 3]);
    });

    test("address listeners of an object receive the version they were notified for", () => {
        const store = createState({ row: { n: 0 } });
        const row = store.at("row");
        const seen: number[][] = [[], []];
        row.subscribe((v) => {
            seen[0].push((v as { n: number }).n);
            if ((v as { n: number }).n === 1) store.set({ row: { n: 2 } });
        });
        row.subscribe((v) => seen[1].push((v as { n: number }).n));
        store.set({ row: { n: 1 } });
        expect(seen).toEqual([
            [1, 2],
            [1, 2],
        ]);
    });

    test("a root subscriber write does not change the value its address listeners receive", () => {
        const store = createState({ rows: [{ qty: 1 }, { qty: 2 }] });
        const first = store.at("rows", 0, "qty");
        const seen: unknown[] = [];
        store.subscribe((v) => {
            // Removes the first row: the address now resolves to the second.
            if (v.rows.length === 2 && v.rows[0].qty === 5)
                store.update((d) => {
                    d.rows.shift();
                });
        });
        first.subscribe((v) => seen.push(v));
        first.set(5);
        expect(seen).toEqual([5, 2]);
        expect(store.get("rows", 0, "qty")).toBe(2);
    });
});

describe("derived values follow the latest state", () => {
    test("computed states and sumBy never go back to an older value", () => {
        const store = createState({ items: [{ qty: 1 }] });
        const total = createComputedState(
            () => store.get().items.reduce((s, i) => s + i.qty, 0),
            [store],
        );
        const sum = store.sumBy("items", "qty");
        const totals: number[] = [];
        const sums: number[] = [];
        total.subscribe((v) => totals.push(v));
        sum.subscribe((v) => sums.push(v));
        store.subscribe((v) => {
            if (v.items[0].qty < 4)
                store.update((d) => {
                    d.items[0].qty++;
                });
        });
        store.subscribe(() => {
            // A derived read inside a delivery sees the committed state.
            totals.push(-total.get());
        });
        store.update((d) => {
            d.items[0].qty = 2;
        });
        const positive = (values: number[]) => values.filter((v) => v > 0);
        for (const values of [positive(totals), sums])
            for (let i = 1; i < values.length; i++)
                expect(values[i]).toBeGreaterThanOrEqual(values[i - 1]);
        expect(positive(totals).at(-1)).toBe(4);
        expect(sums.at(-1)).toBe(4);
        expect(total.get()).toBe(4);
    });

    test("a subscriber of a computed state writes to its source", () => {
        const store = createState({ n: 1 });
        const doubled = createComputedState(() => store.get().n * 2, [store]);
        const returned: boolean[] = [];
        const seen: number[] = [];
        doubled.subscribe((v) => {
            seen.push(v);
            if (v === 4) returned.push(store.set({ n: 3 }));
        });
        store.set({ n: 2 });
        expect(returned).toEqual([true]);
        expect(seen).toEqual([4, 6]);
    });
});

describe("batch mode", () => {
    test("a write in a batched delivery commits at once and publishes in the next delivery", async () => {
        const store = createState({ n: 0 }, { batch: true });
        const log: string[] = [];
        const returned: boolean[] = [];
        store.subscribe((v) => {
            log.push(`a${v.n}`);
            if (v.n === 1) {
                returned.push(store.set({ n: 2 }));
                log.push(`get ${store.get().n}`);
            }
        });
        store.subscribe((v) => log.push(`b${v.n}`));
        store.set({ n: 1 });
        expect(log).toEqual([]);
        await tick();
        expect(returned).toEqual([true]);
        expect(log).toEqual(["a1", "get 2", "b1", "a2", "b2"]);
    });

    test("batched address listeners keep the version of their delivery", async () => {
        const store = createState({ qty: 0 }, { batch: true });
        const qty = store.at("qty");
        const seen: number[][] = [[], []];
        qty.subscribe((v) => {
            seen[0].push(v as number);
            if (v === 1) qty.set(2);
        });
        qty.subscribe((v) => seen[1].push(v as number));
        qty.set(1);
        await tick();
        expect(seen).toEqual([
            [1, 2],
            [1, 2],
        ]);
    });
});

describe("a subscriber loop", () => {
    const LOOP = /more than 100 writes in a row/;

    test("the write after 100 in a row throws to the subscriber and the state stays consistent", () => {
        const store = createState(0);
        const errors: string[] = [];
        const seen: number[] = [];
        store.subscribe((v) => {
            seen.push(v);
            try {
                store.set(v + 1);
            } catch (error) {
                errors.push((error as Error).message);
            }
        });
        expect(store.set(1)).toBe(true);
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(LOOP);
        expect(store.get()).toBe(101);
        expect(seen).toEqual(Array.from({ length: 101 }, (_, i) => i + 1));
        // The count restarts once the store is quiet.
        errors.length = 0;
        seen.length = 0;
        store.set(1000);
        expect(errors).toHaveLength(1);
        expect(store.get()).toBe(1100);
    });

    test("a batched loop is counted across deliveries until the store is quiet", async () => {
        const store = createState(0, { batch: true });
        const errors: string[] = [];
        let deliveries = 0;
        store.subscribe((v) => {
            deliveries++;
            try {
                store.set(v + 1);
            } catch (error) {
                errors.push((error as Error).message);
            }
        });
        store.set(1);
        for (let i = 0; i < 200 && errors.length === 0; i++) await tick();
        await tick();
        expect(errors).toHaveLength(1);
        expect(errors[0]).toMatch(LOOP);
        expect(store.get()).toBe(101);
        expect(deliveries).toBe(101);
    });
});
