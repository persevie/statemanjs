/** @jest-environment node */
import { createState } from "../index";

test("sum publishes only committed totals, counting aliases and preserving old snapshots", () => {
    const file = { sent: 4, name: "a" };
    const state = createState({ files: [file, { sent: 0, name: "b" }, file] });
    const sum = state.sumBy("files", "sent");
    // @ts-expect-error a string field cannot be summed
    state.sumBy("files", "name");
    const a = state.at("files", 0, "sent");
    const b = state.at("files", 1, "sent");
    const live = state.live().files[0];
    const snapshot = state.get();
    const seen: number[] = [];
    const totalsInListener: number[] = [];
    state.subscribe(() => totalsInListener.push(sum.get()));
    const stop = sum.subscribe((n) => seen.push(n));
    expect(sum.get()).toBe(8);
    expect(() =>
        state.update((d) => {
            d.files[0].sent = 7;
            expect(sum.get()).toBe(8);
            throw Error("rollback");
        }),
    ).toThrow("rollback");
    a.set(6);
    state.updateFields((write) => {
        write(a, 5);
        write(b, 2);
    });
    state.update((d) => {
        d.files.splice(0, 1);
        d.files.reverse();
    });
    state.update((d) => {
        d.files.push(d.files[0]);
    });
    state.update((d) => {
        d.files[0].sent = 3;
        d.files[1].sent = 9;
    });
    expect(live.sent).toBe(3);
    expect(snapshot.files[0].sent).toBe(4);
    state.update((d) => {
        d.files = [{ sent: 20, name: "replacement" }];
    });
    state.set({ files: [] });
    expect(seen).toEqual([12, 7, 12, 15, 20, 0]);
    expect(totalsInListener).toEqual([12, 12, 7, 12, 15, 20, 0]);
    stop();
});

test("deltas across unread revisions match index-order addition in every number domain", () => {
    const state = createState([{ n: 2 }, { n: 3 }, { n: 4 }]);
    const total = state.sumBy("n");
    expect(total.get()).toBe(9);
    const field = state.at(1, "n");
    for (const n of [
        10,
        0,
        0.1,
        -6,
        NaN,
        Infinity,
        -Infinity,
        2 ** 53,
        -0,
        Number.MAX_SAFE_INTEGER,
        3,
    ]) {
        field.set(23);
        field.set(n);
        expect(total.get()).toBe(state.live().reduce((s, row) => s + row.n, 0));
    }
});

test("holes, missing own fields, replaced arrays and recovery use the current collection", () => {
    const sparse = new Array<{ n: number }>(12);
    sparse[9] = { n: 8 };
    const state = createState(sparse);
    const sum = state.sumBy("n");
    expect(sum.get()).toBe(8);
    state.update((d) => {
        Reflect.deleteProperty(d[9], "n");
    });
    expect(() => sum.get()).toThrow(/own numeric/);
    state.update((d) => {
        d[9].n = 9;
    });
    expect(sum.get()).toBe(9);
    state.update((d) => {
        d.length = 5;
    });
    expect(sum.get()).toBe(0);
});

test("sums only existing indices, including hidden rows after a dense edit", () => {
    const rows = [{ n: 1.5 }, { n: 2.25 }, { n: 4 }];
    const state = createState(rows);
    const total = state.sumBy("n");
    expect(total.get()).toBe(7.75);
    state.update((draft) => {
        delete draft[1];
    });
    expect(total.get()).toBe(5.5);
    state.update((draft) => {
        draft[1] = { n: 3 };
    });
    expect(total.get()).toBe(8.5);

    const decorated = new Array<{ n: number }>(100);
    Object.defineProperty(decorated, 80, {
        value: { n: 3 },
        enumerable: false,
    });
    Object.defineProperty(decorated, "080", { value: { n: 901 } });
    Object.defineProperty(decorated, Symbol("more"), { value: { n: 902 } });
    decorated[2] = { n: 4 };
    state.set(decorated);
    expect(total.get()).toBe(7);
    state.at(80, "n").set(2.5);
    expect(total.get()).toBe(6.5);
});

test("untracked environments still read the committed total", () => {
    const state = createState([{ n: 1 }]);
    const weak = globalThis.WeakRef;
    try {
        Reflect.set(globalThis, "WeakRef", undefined);
        const sum = state.sumBy("n");
        expect(sum.get()).toBe(1);
        state.at(0, "n").set(7);
        expect(sum.get()).toBe(7);
    } finally {
        globalThis.WeakRef = weak;
    }
});

test("independent numeric fields follow map-entry replacement and missing collections", () => {
    const files = createState(
        new Map([
            [
                "queue",
                [
                    { sent: 2, size: 8 },
                    { sent: 1, size: 9 },
                ],
            ],
        ]),
    );
    const sent = files.sumBy({ key: "queue" }, "sent");
    const size = files.sumBy({ key: "queue" }, "size");
    expect([sent.get(), size.get()]).toEqual([3, 17]);
    files.update((d) => {
        d.get("queue")!.reverse();
    });
    files.at({ key: "queue" }, 0, "sent").set(4);
    expect([sent.get(), size.get()]).toEqual([6, 17]);
    files.update((d) => {
        d.delete("queue");
    });
    expect(() => sent.get()).toThrow(/requires an array/);
    files.update((d) => {
        d.set("queue", [{ sent: 0, size: 5 }]);
    });
    expect([sent.get(), size.get()]).toEqual([0, 5]);
});

test("ordered reads across dirty batches retain alias counts when integer deltas resume", () => {
    const row = { n: 1e16 };
    const state = createState([row, { n: -1e16 }, row, { n: 1 }]);
    const sum = state.sumBy("n");
    expect(sum.get()).toBe(1e16);
    state.update((d) => {
        d[0].n = 0.25;
        d[1].n = -0.5;
        d[3].n = 2;
    });
    expect(sum.get()).toBe(2);
    state.at(0, "n").set(NaN);
    state.at(2, "n").set(5);
    state.at(1, "n").set(7);
    expect(sum.get()).toBe(19);
    state.at(2, "n").set(6);
    expect(sum.get()).toBe(21);
    state.at(0, "n").set(-0.25);
    state.update((d) => {
        d.splice(2, 1);
    });
    expect(sum.get()).toBe(8.75);
});
