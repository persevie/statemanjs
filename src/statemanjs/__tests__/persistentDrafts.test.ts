/** @jest-environment node */
/* eslint-disable @typescript-eslint/no-explicit-any -- drafts are probed through every proxy trap. */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createState } from "../index";

// One persistent draft per node. An update can use a
// draft only after it has issued that draft itself.

const traps: [string, (draft: any) => unknown][] = [
    ["get", (d) => d.n],
    ["set", (d) => (d.n = 5)],
    ["has", (d) => "n" in d],
    ["ownKeys", (d) => Object.keys(d)],
    [
        "getOwnPropertyDescriptor",
        (d) => Object.getOwnPropertyDescriptor(d, "n"),
    ],
    ["deleteProperty", (d) => delete d.n],
    ["defineProperty", (d) => Object.defineProperty(d, "x", { value: 1 })],
    ["getPrototypeOf", (d) => Object.getPrototypeOf(d)],
    ["setPrototypeOf", (d) => Object.setPrototypeOf(d, null)],
    ["isExtensible", (d) => Object.isExtensible(d)],
    ["preventExtensions", (d) => Object.preventExtensions(d)],
];

test("drafts of one node in different updates are the same object", () => {
    const store = createState({ row: { n: 1 }, list: [{ n: 2 }] });
    const seen: object[][] = [];
    for (let i = 0; i < 3; i++)
        store.update((draft) => {
            seen.push([draft, draft.row, draft.list, draft.list[0]]);
            draft.row.n++;
        });
    for (let i = 0; i < 4; i++) {
        expect(seen[1][i]).toBe(seen[0][i]);
        expect(seen[2][i]).toBe(seen[0][i]);
    }
    expect(store.get().row.n).toBe(4);
});

test("a kept draft expires on every trap after commit and after rollback", () => {
    const store = createState({ row: { n: 1 }, list: [1, 2] });
    for (const abort of [false, true]) {
        let root: any, row: any, list: any;
        const edit = () =>
            store.update((draft) => {
                root = draft;
                row = draft.row;
                list = draft.list;
                if (abort) throw Error("cancel");
            });
        if (abort) expect(edit).toThrow("cancel");
        else edit();
        for (const draft of [root, row, list])
            for (const [name, trap] of traps)
                expect(() => trap(draft), name).toThrow(
                    expect.objectContaining({
                        name: "TypeError",
                        message: expect.stringMatching(/expired/),
                    }),
                );
    }
    expect(store.get()).toEqual({ row: { n: 1 }, list: [1, 2] });
});

test("a kept draft is rejected by a later update until that update reaches its node", () => {
    const store = createState({ row: { n: 1 }, other: { n: 1 } });
    let kept: any;
    store.update((draft) => {
        kept = draft.row;
    });
    expect(() =>
        store.update((draft) => {
            draft.other.n = 2;
            kept.n = 2;
        }),
    ).toThrow(/expired/);
    expect(() =>
        store.update((draft) => {
            draft.other = kept;
        }),
    ).toThrow(/draft can only be used by its active update/);
    expect(store.get()).toEqual({ row: { n: 1 }, other: { n: 1 } });
    store.update((draft) => {
        expect(draft.row).toBe(kept);
        kept.n = 3;
        draft.other = kept;
    });
    const snapshot = store.get();
    expect(snapshot.row.n).toBe(3);
    expect(snapshot.other).toBe(snapshot.row);
    expect(() => kept.n).toThrow(/expired/);
});

test("methods taken from a draft expire with the update that issued them", () => {
    const store = createState({ list: [1, 2, 3], map: new Map([["a", 1]]) });
    let shift!: () => unknown;
    let set!: (key: string, value: number) => unknown;
    store.update((draft) => {
        shift = draft.list.shift;
        set = draft.map.set;
    });
    store.update((draft) => {
        draft.list.push(4);
        draft.map.get("a");
        expect(() => Reflect.apply(shift, draft.list, [])).toThrow(/expired/);
        expect(() => Reflect.apply(set, draft.map, ["b", 2])).toThrow(
            /expired/,
        );
    });
    expect(store.get().list).toEqual([1, 2, 3, 4]);
    expect([...store.get().map]).toEqual([["a", 1]]);
});

const gc = () => {
    setFlagsFromString("--expose-gc");
    return runInNewContext("gc") as () => void;
};

// WeakRef targets stay alive until the current job ends: yield, then collect.
async function collected(target: WeakRef<object>) {
    const collect = gc();
    const control = new WeakRef({ payload: new Array(1000).fill(0) });
    for (let i = 0; i < 6 && (target.deref() || control.deref()); i++) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        collect();
    }
    expect(control.deref()).toBeUndefined();
    return target.deref() === undefined;
}

test("a node removed from the state is collected together with its draft", async () => {
    const store = createState<any>({ row: { n: 1 }, other: { n: 1 } });
    let draft!: WeakRef<object>;
    store.update((d) => {
        draft = new WeakRef(d.row);
        d.row.n = 2;
    });
    store.update((d) => {
        delete d.row;
    });
    expect(store.get()).toEqual({ other: { n: 1 } });
    expect(await collected(draft)).toBe(true);
});

test("a held draft of a child does not retain its removed parent", async () => {
    const store = createState<any>({
        outer: {
            parent: { child: { n: 1 }, payload: new Array(1000).fill(0) },
        },
        other: { x: 1 },
    });
    const parent = new WeakRef(store.get().outer.parent);
    let held: any;
    store.update((d) => {
        held = d.outer.parent.child;
    });
    store.update((d) => {
        delete d.outer;
    });
    expect(store.get()).toEqual({ other: { x: 1 } });
    expect(await collected(parent)).toBe(true);
    expect(() => held.n).toThrow(/expired/);
});

// The draft object lives with its node, but after its update
// closes it must not keep a removed branch (its node, data and views) alive.
test("a held expired draft does not retain its removed branch", async () => {
    const store = createState<any>({
        branch: { qty: 1, rows: [{ n: 1 }] },
        other: { qty: 2 },
    });
    const live = new WeakRef(store.live().branch);
    const liveRow = new WeakRef(store.live().branch.rows[0]);
    let held: any;
    store.update((d) => {
        held = d.branch;
    });
    expect(() => held.qty).toThrow(/expired/);
    store.update((d) => {
        delete d.branch;
    });
    expect(store.get()).toEqual({ other: { qty: 2 } });
    expect(await collected(live)).toBe(true);
    expect(await collected(liveRow)).toBe(true);
    expect(() => held.qty).toThrow(/expired/);
    expect(store.live().other.qty).toBe(2);
});

test("a branch re-attached after its removal is issued the same draft", () => {
    const store = createState<any>({ list: [{ n: 1 }, { n: 2 }] });
    let first: any;
    store.update((d) => {
        first = d.list[0];
    });
    const removed = store.live().list[0];
    store.update((d) => {
        d.list.shift();
    });
    expect(() => first.n).toThrow(/expired/);
    store.update((d) => {
        d.list.push(removed);
        expect(d.list[1]).toBe(first);
        first.n = 5;
    });
    expect(store.get().list).toEqual([{ n: 2 }, { n: 5 }]);
    expect(() => first.n).toThrow(/expired/);
});

test("a held expired root draft does not retain a root replaced by set", async () => {
    const store = createState<any>({ rows: [{ n: 1 }], payload: { n: 2 } });
    const live = new WeakRef(store.live().payload);
    let held: any;
    store.update((d) => {
        held = d;
    });
    store.set({ fresh: true });
    expect(await collected(live)).toBe(true);
    expect(() => held.rows).toThrow(/expired/);
    store.update((d) => {
        expect(d === held).toBe(false);
        d.fresh = false;
    });
    expect(store.get()).toEqual({ fresh: false });
});

test("a former root moved under the new root keeps its draft", () => {
    const store = createState<any>({ n: 1 });
    let oldRoot: any;
    store.update((d) => {
        oldRoot = d;
    });
    store.set({ inner: store.live() });
    store.update((d) => {
        expect(d.inner).toBe(oldRoot);
        d.inner.n = 2;
    });
    expect(store.get()).toEqual({ inner: { n: 2 } });
    expect(() => oldRoot.n).toThrow(/expired/);
    store.set(store.live().inner);
    store.update((d) => {
        expect(d).toBe(oldRoot);
        d.n = 3;
    });
    expect(store.get()).toEqual({ n: 3 });
});
