/** @jest-environment node */
/* eslint-disable @typescript-eslint/no-explicit-any -- random graphs have no static shape. */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createState } from "../index";
import { OwnedSnapshot } from "../service/ownedSnapshot";
import { OwnedNode } from "../shared/ownedGraph";

// Compares a snapshot with an independent plain object model. The model is a
// graph: one model object must map to one snapshot object everywhere.
function expectSame(snapshot: unknown, model: unknown, path = "root") {
    const pairs = new Map<object, unknown>();
    const stack: [unknown, unknown, string][] = [[snapshot, model, path]];
    while (stack.length) {
        const [actual, expected, at] = stack.pop()!;
        if (expected === null || typeof expected !== "object") {
            if (!Object.is(actual, expected))
                throw new Error(`${at}: ${String(actual)} !== ${expected}`);
            continue;
        }
        if (actual === null || typeof actual !== "object")
            throw new Error(`${at}: expected an object`);
        if (pairs.has(expected)) {
            if (pairs.get(expected) !== actual)
                throw new Error(`${at}: shared object lost its identity`);
            continue;
        }
        pairs.set(expected, actual);
        if (expected instanceof Date) {
            if (!(actual instanceof Date)) throw new Error(`${at}: not a Date`);
            if (actual.getTime() !== expected.getTime())
                throw new Error(`${at}: date differs`);
        } else if (expected instanceof Uint8Array) {
            const bytes = actual as Uint8Array;
            if (bytes.length !== expected.length)
                throw new Error(`${at}: byte length differs`);
            for (let i = 0; i < expected.length; i++)
                if (bytes[i] !== expected[i])
                    throw new Error(`${at}[${i}]: byte differs`);
        } else if (expected instanceof Map) {
            const map = actual as Map<unknown, unknown>;
            if (map.size !== expected.size)
                throw new Error(`${at}: map size differs`);
            for (const [key, value] of expected) {
                if (!map.has(key)) throw new Error(`${at}: missing ${key}`);
                stack.push([map.get(key), value, `${at}.get(${key})`]);
            }
        } else if (expected instanceof Set) {
            const set = actual as Set<unknown>;
            if (set.size !== expected.size)
                throw new Error(`${at}: set size differs`);
            for (const value of expected)
                if (!set.has(value)) throw new Error(`${at}: missing ${value}`);
        } else {
            if (Array.isArray(expected) !== Array.isArray(actual))
                throw new Error(`${at}: array kind differs`);
            if (!Object.isFrozen(actual)) throw new Error(`${at}: not frozen`);
            const keys = Object.keys(expected);
            const found = Object.keys(actual as object);
            if (keys.join() !== found.join())
                throw new Error(`${at}: keys ${found} !== ${keys}`);
            for (const key of keys)
                stack.push([
                    (actual as any)[key],
                    (expected as any)[key],
                    `${at}.${key}`,
                ]);
        }
    }
}

// A structural copy of a snapshot, made when it is retained.
function copyGraph(value: unknown) {
    const copies = new Map<object, unknown>();
    const copy = (input: unknown): unknown => {
        if (input === null || typeof input !== "object") return input;
        if (copies.has(input)) return copies.get(input);
        if (input instanceof Date) {
            const date = new Date(input.getTime());
            copies.set(input, date);
            return date;
        }
        if (input instanceof Uint8Array) {
            const bytes = Uint8Array.from(input);
            copies.set(input, bytes);
            return bytes;
        }
        if (input instanceof Map) {
            const map = new Map();
            copies.set(input, map);
            for (const [k, v] of input) map.set(k, copy(v));
            return map;
        }
        if (input instanceof Set) {
            const set = new Set(input);
            copies.set(input, set);
            return set;
        }
        const target: any = Array.isArray(input) ? [] : {};
        copies.set(input, target);
        for (const key of Object.keys(input))
            target[key] = copy((input as any)[key]);
        return target;
    };
    return copy(value);
}

describe("snapshot version reuse", () => {
    test("an untouched composite subtree keeps its snapshot identity", () => {
        const row = (i: number) => ({
            id: i,
            progress: { loaded: 0, total: 10 },
            meta: { type: "bin", tags: ["a", "b"] },
        });
        const store = createState({
            files: Array.from({ length: 64 }, (_, i) => row(i)),
            settings: { theme: { dark: true }, list: [1, 2] },
        });
        const first = store.get();
        store.update((d) => {
            d.files[3].progress.loaded = 5;
        });
        const second = store.get();
        expect(second).not.toBe(first);
        expect(second.files).not.toBe(first.files);
        expect(second.files[3]).not.toBe(first.files[3]);
        expect(second.files[3].progress.loaded).toBe(5);
        expect(first.files[3].progress.loaded).toBe(0);
        expect(second.files[3].meta).toBe(first.files[3].meta);
        expect(second.files[2]).toBe(first.files[2]);
        expect(second.files[2].meta.tags).toBe(first.files[2].meta.tags);
        expect(second.settings).toBe(first.settings);

        store.at("files", 7, "meta", "type").set("text");
        const third = store.get();
        expect(third.files[7].meta.type).toBe("text");
        expect(third.files[7].meta.tags).toBe(second.files[7].meta.tags);
        expect(third.files[3]).toBe(second.files[3]);
        expect(third.settings).toBe(first.settings);
        expect(second.files[7].meta.type).toBe("bin");
    });

    test("a node shared by two parents shows an edit made through one", () => {
        const shared = { value: 1, child: { deep: 1 } };
        const store = createState({
            left: { item: shared, other: { x: 1 } },
            right: { item: shared, list: [shared] },
        });
        const before = store.get();
        expect(before.left.item).toBe(before.right.item);
        store.update((d) => {
            d.left.item.child.deep = 2;
        });
        const after = store.get();
        expect(after.right.item.child.deep).toBe(2);
        expect(after.right.list[0]).toBe(after.left.item);
        expect(after.left.other).toBe(before.left.other);
        store.at("right", "item", "value").set(9);
        const last = store.get();
        expect(last.left.item.value).toBe(9);
        expect(last.right.list[0].value).toBe(9);
        expect(before.left.item.child.deep).toBe(1);
    });

    test("a moved node updates its new parent", () => {
        const store = createState({
            from: { items: [{ n: { v: 1 } }, { n: { v: 2 } }] },
            to: { items: [] as { n: { v: number } }[] },
        });
        const first = store.get();
        store.update((d) => {
            d.to.items.push(d.from.items.shift()!);
        });
        const moved = store.get();
        expect(moved.from.items).toHaveLength(1);
        expect(moved.to.items[0].n.v).toBe(1);
        store.update((d) => {
            d.to.items[0].n.v = 3;
        });
        const edited = store.get();
        expect(edited.to.items[0].n.v).toBe(3);
        // A live former parent may keep a stale owner reference: it may
        // be rebuilt, but its untouched rows keep their identity.
        expect(edited.from).toEqual(moved.from);
        expect(edited.from.items[0]).toBe(moved.from.items[0]);
        expect(first.from.items[0].n.v).toBe(1);
    });

    test("removing one of two references keeps the other reference current", () => {
        const shared = { v: { n: 1 } };
        const store = createState({ a: { s: shared }, b: { s: shared } });
        store.get();
        store.update((d) => {
            delete (d.a as any).s;
        });
        const removed = store.get();
        expect(removed.a).toEqual({});
        store.update((d) => {
            d.b.s.v.n = 2;
        });
        expect(store.get().b.s.v.n).toBe(2);
        expect(removed.b.s.v.n).toBe(1);
    });

    test("a structural edit can close a cycle through cached nodes", () => {
        const store = createState<any>({
            a: { name: "a", data: { n: 1 } },
            b: { name: "b", data: { n: 2 } },
        });
        const first = store.get();
        store.update((d) => {
            d.a.next = d.b;
            d.b.next = d.a;
        });
        const cyclic = store.get();
        expect(cyclic.a.next).toBe(cyclic.b);
        expect(cyclic.b.next).toBe(cyclic.a);
        expect(cyclic.a.data).toBe(first.a.data);
        store.update((d) => {
            d.a.data.n = 5;
        });
        const edited = store.get();
        expect(edited.b.next.data.n).toBe(5);
        expect(edited.a.next).toBe(edited.b);
        expect(cyclic.a.data.n).toBe(1);
        store.update((d) => {
            delete d.b.next;
        });
        const open = store.get();
        expect(open.b.next).toBeUndefined();
        expect(open.a.next).toBe(open.b);
        store.update((d) => {
            d.b.data.n = 7;
        });
        expect(store.get().a.next.data.n).toBe(7);
    });

    test("in-place appends, private splices and address writes reach cached parents", () => {
        const store = createState({
            list: [{ v: { n: 0 } }],
            holder: { inner: { box: { n: 0 }, count: 0 } },
        });
        const first = store.get();
        store.update((d) => {
            d.list.push({ v: { n: 1 } });
        });
        const appended = store.get();
        expect(appended.list).toHaveLength(2);
        expect(appended.list[0]).toBe(first.list[0]);
        expect(appended.holder).toBe(first.holder);
        store.update((d) => {
            d.list.splice(0, 1, { v: { n: 2 } });
        });
        expect(store.get().list.map((item) => item.v.n)).toEqual([2, 1]);
        // `inner` holds an owned child, so the address writes in place.
        store.at("holder", "inner", "count").set(4);
        const written = store.get();
        expect(written.holder.inner.count).toBe(4);
        expect(written.holder.inner.box).toBe(first.holder.inner.box);
        expect(appended.holder.inner.count).toBe(0);
        store.updateFields((write) => {
            write(store.at("holder", "inner", "box", "n"), 8);
        });
        expect(store.get().holder.inner.box.n).toBe(8);
    });

    test("a rolled back update and a failed projection leave cached versions usable", () => {
        const store = createState({
            rows: [{ id: 1 }, { id: 2 }, { id: 3 }],
            tree: { leaf: { n: 0 }, other: { m: 0 } },
        });
        const first = store.get();
        expect(() =>
            store.update((d) => {
                d.tree.leaf.n = 9;
                throw new Error("rollback");
            }),
        ).toThrow("rollback");
        expect(store.get()).toBe(first);

        const rotation = vi
            .spyOn(OwnedSnapshot.prototype as any, "projectRotation")
            .mockImplementationOnce(() => {
                throw new Error("projection failed");
            });
        try {
            store.update((d) => {
                d.tree.leaf.n = 1;
            });
            store.update((d) => {
                d.rows.push(d.rows.shift()!);
            });
            expect(() => store.get()).toThrow("projection failed");
        } finally {
            rotation.mockRestore();
        }
        const recovered = store.get();
        expect(recovered.tree.leaf.n).toBe(1);
        expect(recovered.tree.other).toBe(first.tree.other);
        expect(recovered.rows.map((row) => row.id)).toEqual([2, 3, 1]);
        store.update((d) => {
            d.tree.leaf.n = 2;
        });
        expect(store.get().tree.leaf.n).toBe(2);
    });

    test("set() keeps cached versions of live nodes it reuses", () => {
        const store = createState<any>({
            kept: { inner: { n: 1 } },
            dropped: { n: 2 },
        });
        const first = store.get();
        store.set({ again: store.live().kept, fresh: { n: 3 } });
        const replaced = store.get();
        expect(replaced.again).toBe(first.kept);
        store.update((d) => {
            d.again.inner.n = 4;
        });
        const edited = store.get();
        expect(edited.again.inner.n).toBe(4);
        expect(edited.fresh).toBe(replaced.fresh);
        expect(first.kept.inner.n).toBe(1);
    });

    test("several commits without a read are all visible at the next read", () => {
        const store = createState({
            a: { x: { n: 0 } },
            b: [{ y: { n: 0 } }, { y: { n: 0 } }],
        });
        const first = store.get();
        store.update((d) => {
            d.a.x.n = 1;
        });
        store.at("b", 1, "y", "n").set(2);
        store.update((d) => {
            d.b.push({ y: { n: 3 } });
        });
        store.update((d) => {
            d.b[2].y.n = 4;
        });
        const last = store.get();
        expect(last.a.x.n).toBe(1);
        expect(last.b.map((item) => item.y.n)).toEqual([0, 2, 4]);
        expect(last.b[0]).toBe(first.b[0]);
    });

    test("reads served by dictionary history are followed by a correct full read", () => {
        const rows: Record<string, { n: number }> = {};
        for (let i = 0; i < 200; i++) rows["k" + i] = { n: i };
        const store = createState<any>({ dict: rows });
        const model: any = { dict: {} };
        for (let i = 0; i < 200; i++) model.dict["k" + i] = { n: i };
        expectSame(store.get(), model);
        const read = vi.spyOn(OwnedSnapshot.prototype, "read");
        try {
            for (let i = 0; i < 6; i++) {
                store.update((d) => {
                    d.dict["k" + i].n = 1000 + i;
                });
                model.dict["k" + i].n = 1000 + i;
                expectSame(store.get(), model);
            }
            store.update((d) => {
                d.dict.added = { n: -1 };
            });
            model.dict.added = { n: -1 };
            expectSame(store.get(), model);
            // History layers answered at least one of these reads.
            expect(read.mock.calls.length).toBeLessThan(7);
        } finally {
            read.mockRestore();
        }
        store.update((d) => {
            d.extra = { n: 1 };
        });
        model.extra = { n: 1 };
        store.update((d) => {
            d.dict.k10.n = 5;
        });
        model.dict.k10.n = 5;
        expectSame(store.get(), model);
    });

    test("20 000 levels of nesting do not overflow the stack", () => {
        const depth = 20_000;
        let input: any = { n: 0 };
        for (let i = 0; i < depth; i++) input = { child: input, level: i };
        const store = createState<any>({ chain: input, side: { s: 1 } });
        const first = store.get();
        store.update((d) => {
            let node = d.chain;
            while (node.child) node = node.child;
            node.n = 1;
        });
        const second = store.get();
        let node = second.chain;
        let levels = 0;
        while (node.child) {
            node = node.child;
            levels++;
        }
        expect(levels).toBe(depth);
        expect(node.n).toBe(1);
        expect(second.side).toBe(first.side);
        store.update((d) => {
            d.side.s = 2;
        });
        const third = store.get();
        expect(third.chain).toBe(second.chain);
    });
});

// A dirty array whose only change lies in one child's subtree copies
// its previous version and rebuilds that one slot.
describe("path reads of cached subtrees", () => {
    const row = (i: number) => ({
        id: i,
        progress: { loaded: 0, total: 10 },
        meta: { type: "bin", tags: ["a", "b"] },
    });
    const make = () =>
        createState({ files: Array.from({ length: 8 }, (_, i) => row(i)) });

    test("an untouched subtree read by path is the root snapshot's object", () => {
        const store = make();
        const root = store.get();
        expect(store.get("files")).toBe(root.files);
        expect(store.get("files", 2)).toBe(root.files[2]);
        expect(store.get("files", 2, "meta")).toBe(root.files[2].meta);
        expect(store.get("files", 2, "meta", "tags")).toBe(
            root.files[2].meta.tags,
        );
    });

    test("an edit inside a subtree is visible to a path read before a root read", () => {
        const store = make();
        const root = store.get();
        store.update((d) => {
            d.files[2].progress.loaded = 7;
        });
        const read = store.get("files", 2);
        expect(read).not.toBe(root.files[2]);
        expect(read!.progress.loaded).toBe(7);
        // A dirty node is captured as before; captures share no versions.
        expect(read!.meta).toEqual(root.files[2].meta);
        expect(store.get("files", 2, "progress")!.loaded).toBe(7);
        expect(store.get("files")![2].progress.loaded).toBe(7);
        // The neighbour row and its subtree are untouched.
        expect(store.get("files", 3)).toBe(root.files[3]);
        expect(store.get("files", 3, "meta", "tags")).toBe(
            root.files[3].meta.tags,
        );
        expect(root.files[2].progress.loaded).toBe(0);
        expect(store.get().files[2].progress.loaded).toBe(7);
    });

    test("an edit in a neighbour row leaves a path read unchanged", () => {
        const store = make();
        const root = store.get();
        store.update((d) => {
            d.files[5].meta.type = "text";
        });
        const next = store.get();
        expect(store.get("files", 4)).toBe(root.files[4]);
        expect(store.get("files", 5, "meta")!.type).toBe("text");
        expect(store.get("files", 5)).toBe(next.files[5]);
        expect(store.get("files", 5, "meta", "tags")).toBe(
            root.files[5].meta.tags,
        );
    });

    test("structural edits and several unread commits reach path reads", () => {
        const store = make();
        store.get();
        store.update((d) => {
            d.files[1].meta.tags.push("c");
        });
        store.update((d) => {
            d.files[1].progress.total = 20;
        });
        store.at("files", 1, "meta", "type").set("img");
        expect(store.get("files", 1, "meta", "tags")).toEqual(["a", "b", "c"]);
        expect(store.get("files", 1)).toEqual({
            id: 1,
            progress: { loaded: 0, total: 20 },
            meta: { type: "img", tags: ["a", "b", "c"] },
        });
        store.update((d) => {
            d.files.push(d.files.shift()!);
        });
        expect(store.get("files", 0)!.id).toBe(1);
        expect(store.get("files", 7)!.id).toBe(0);
        expect(store.get().files.map((f) => f.id)).toEqual([
            1, 2, 3, 4, 5, 6, 7, 0,
        ]);
    });
});

describe("snapshot version reuse patches one changed array slot", () => {
    const rows = (count: number) =>
        Array.from({ length: count }, (_, i) => ({
            id: i,
            p: { v: 0 },
            m: { tags: ["t" + i] },
        }));

    test("untouched rows keep their identity across consecutive patches", () => {
        const store = createState({ list: rows(16), side: { s: 1 } });
        const first = store.get();
        store.update((d) => {
            d.list[5].p.v = 1;
        });
        const second = store.get();
        expect(second.list).not.toBe(first.list);
        expect(Object.isFrozen(second.list)).toBe(true);
        expect(Object.getPrototypeOf(second.list)).toBe(Array.prototype);
        expect(second.list).toHaveLength(16);
        expect(second.list[5].p.v).toBe(1);
        expect(second.list[5].m).toBe(first.list[5].m);
        expect(first.list[5].p.v).toBe(0);
        for (let i = 0; i < 16; i++)
            if (i !== 5) expect(second.list[i]).toBe(first.list[i]);
        expect(second.side).toBe(first.side);
        store.update((d) => {
            d.list[9].m.tags.push("x");
        });
        const third = store.get();
        expect(third.list[9].m.tags).toEqual(["t9", "x"]);
        expect(third.list[5]).toBe(second.list[5]);
        expect(second.list[9].m.tags).toEqual(["t9"]);
        for (let i = 0; i < 16; i++)
            if (i !== 9) expect(third.list[i]).toBe(second.list[i]);
    });

    test("a child held in two slots of one array updates both", () => {
        const shared = { p: { v: 0 } };
        const store = createState({
            list: [shared, { p: { v: 7 } }, shared],
        });
        const first = store.get();
        expect(first.list[0]).toBe(first.list[2]);
        store.update((d) => {
            d.list[2].p.v = 3;
        });
        const second = store.get();
        expect(second.list[0].p.v).toBe(3);
        expect(second.list[2]).toBe(second.list[0]);
        expect(second.list[1]).toBe(first.list[1]);
        expect(first.list[0].p.v).toBe(0);
    });

    test("two children changed between reads are both rebuilt", () => {
        const store = createState({ list: rows(8) });
        const first = store.get();
        store.update((d) => {
            d.list[1].p.v = 1;
        });
        store.update((d) => {
            d.list[6].p.v = 6;
        });
        const second = store.get();
        expect(second.list[1].p.v).toBe(1);
        expect(second.list[6].p.v).toBe(6);
        expect(second.list[0]).toBe(first.list[0]);
        expect(second.list[7]).toBe(first.list[7]);
        store.update((d) => {
            d.list[1].p.v = 2;
        });
        store.update((d) => {
            d.list[1].m.tags[0] = "again";
        });
        const third = store.get();
        expect(third.list[1].p.v).toBe(2);
        expect(third.list[1].m.tags[0]).toBe("again");
        expect(third.list[6]).toBe(second.list[6]);
    });

    test("a changed child and a changed own slot are both visible", () => {
        const store = createState<any>({ list: [{ p: { v: 0 } }, 1, 2] });
        const first = store.get();
        store.update((d) => {
            d.list[0].p.v = 5;
        });
        store.update((d) => {
            d.list[2] = 20;
        });
        const second = store.get();
        expect(second.list[0].p.v).toBe(5);
        expect(second.list[2]).toBe(20);
        expect(second.list[1]).toBe(1);
        expect(first.list[2]).toBe(2);
        store.update((d) => {
            d.list[1] = 10;
        });
        store.update((d) => {
            d.list[0].p.v = 6;
        });
        const third = store.get();
        expect(third.list).toEqual([{ p: { v: 6 } }, 10, 20]);
    });

    test("an array shared by two parents is patched once", () => {
        const list = [{ p: { v: 0 } }, 1];
        const store = createState<any>({ a: { list }, b: { list } });
        const first = store.get();
        store.update((d) => {
            d.b.list[0].p.v = 2;
        });
        const second = store.get();
        expect(second.a.list[0].p.v).toBe(2);
        expect(second.b.list).toBe(second.a.list);
        expect(first.a.list[0].p.v).toBe(0);
    });

    test("an edit through a second parent of a shared child reaches the array", () => {
        const shared = { p: { v: 0 } };
        const store = createState({
            list: [{ p: { v: 9 } }, shared],
            holder: { item: shared },
        });
        const first = store.get();
        store.update((d) => {
            d.holder.item.p.v = 4;
        });
        const second = store.get();
        expect(second.list[1].p.v).toBe(4);
        expect(second.holder.item).toBe(second.list[1]);
        expect(second.list[0]).toBe(first.list[0]);
        store.at("holder", "item", "p", "v").set(8);
        const third = store.get();
        expect(third.list[1].p.v).toBe(8);
        expect(third.holder.item).toBe(third.list[1]);
        expect(second.list[1].p.v).toBe(4);
    });

    test("an array that leaves its index keeps identity across unrelated edits", () => {
        // A row gains a nested object: only the row is notified.
        const store = createState<any>({
            items: Array.from({ length: 8 }, (_, i) => ({ id: i, v: 0 })),
            side: { n: 0 },
        });
        for (let i = 1; i <= 3; i++) {
            store.update((d) => {
                d.items[1].v = i;
            });
            store.get();
        }
        store.update((d) => {
            d.items[0].extra = { deep: 1 };
        });
        expect(store.get().items[0].extra.deep).toBe(1);
        for (let i = 1; i <= 3; i++) {
            const before = store.get();
            store.update((d) => {
                d.side.n = i;
            });
            const after = store.get();
            expect(after.side.n).toBe(i);
            expect(after.items).toBe(before.items);
        }
    });

    test("20 000 nested arrays patch without overflowing the stack", () => {
        const depth = 20_000;
        // The leaf row holds a nested record, so no level is an indexed
        // array of scalar records and every level is cached.
        let input: any = [{ p: { n: 0 } }];
        for (let i = 0; i < depth; i++) input = [input, i];
        const store = createState<any>({ chain: input, side: { s: 1 } });
        const first = store.get();
        const edit = (n: number) =>
            store.update((d) => {
                let node = d.chain;
                while (Array.isArray(node[0])) node = node[0];
                node[0].p.n = n;
            });
        const leaf = (snapshot: any) => {
            let node = snapshot.chain;
            let levels = 0;
            while (Array.isArray(node[0])) {
                node = node[0];
                levels++;
            }
            return { levels, n: node[0].p.n };
        };
        edit(1);
        const second = store.get();
        expect(leaf(second)).toEqual({ levels: depth, n: 1 });
        expect(second.side).toBe(first.side);
        edit(2);
        expect(leaf(store.get())).toEqual({ levels: depth, n: 2 });
        expect(leaf(second).n).toBe(1);
    });
});

// Retention. A parent's cached version lives as
// long as the parent node, so a WeakRef to that published object observes
// whether anything still holds the removed parent.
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
    // The control shows that a collection ran.
    expect(control.deref()).toBeUndefined();
    return target.deref() === undefined;
}

const parentState = () => ({
    child: { n: 1 },
    payload: new Array(1000).fill(0),
});

describe("snapshot version reuse does not retain removed parents", () => {
    test("(a) a child moved to another cached parent", async () => {
        const store = createState<any>({ parent: parentState(), holder: {} });
        const parent = new WeakRef(store.get().parent);
        store.update((d) => {
            d.holder.child = d.parent.child;
            delete d.parent;
        });
        expect(store.get().holder.child.n).toBe(1);
        expect(await collected(parent)).toBe(true);
        store.update((d) => {
            d.holder.child.n = 2;
        });
        expect(store.get().holder.child.n).toBe(2);
    });

    test("(b) a child moved under a Map", async () => {
        const store = createState<any>({
            parent: parentState(),
            box: new Map(),
        });
        const parent = new WeakRef(store.get().parent);
        store.update((d) => {
            d.box.set("c", d.parent.child);
            delete d.parent;
        });
        expect(store.get().box.get("c").n).toBe(1);
        expect(await collected(parent)).toBe(true);
        store.update((d) => {
            d.box.get("c").n = 2;
        });
        expect(store.get().box.get("c").n).toBe(2);
    });

    test("(c) a held live view of a removed child", async () => {
        const store = createState<any>({
            outer: { parent: parentState() },
            other: { x: 1 },
        });
        const parent = new WeakRef(store.get().outer.parent);
        const view = store.live().outer.parent.child;
        store.update((d) => {
            delete d.outer;
        });
        expect(store.get()).toEqual({ other: { x: 1 } });
        expect(await collected(parent)).toBe(true);
        expect(view.n).toBe(1);
    });

    test("(d) a child shared from creation, its array replaced by filter", async () => {
        const shared = { n: 1, payload: new Array(1000).fill(0) };
        const store = createState<any>({
            list: [shared, { n: 2 }],
            record: { at: new Date(0), shared },
        });
        const list = new WeakRef(store.get().list);
        store.update((d) => {
            d.list = d.list.filter((item: { n: number }) => item.n !== 1);
        });
        const next = store.get();
        expect(next.list.map((item: { n: number }) => item.n)).toEqual([2]);
        expect(next.record.shared.n).toBe(1);
        expect(await collected(list)).toBe(true);
        store.update((d) => {
            d.record.shared.n = 3;
        });
        expect(store.get().record.shared.n).toBe(3);
    });

    // One test cannot compare the heap with another build. Here the cache's
    // own objects are counted: weak owner references and owner lists
    // reachable from the state must not accumulate across replacements.
    test("repeated filter reassignment keeps owner references bounded", async () => {
        const collect = gc();
        const rows = 4096;
        const store = createState<any>({
            files: Array.from({ length: rows }, (_, i) => ({
                id: i,
                name: "f" + i,
                progress: { loaded: 0, total: 1000 + i },
                meta: { type: "bin", tags: ["a", "b"] },
            })),
        });
        const read = vi.spyOn(OwnedSnapshot.prototype as any, "read");
        store.get();
        const root = read.mock.calls[0][0] as OwnedNode;
        read.mockRestore();
        const ownerObjects = () => {
            const found = new Set<object>();
            const seen = new Set<OwnedNode>([root]);
            const stack = [root];
            while (stack.length) {
                const node = stack.pop()!;
                const owner = node.owner as unknown;
                if (owner instanceof WeakRef) found.add(owner);
                else if (Array.isArray(owner)) {
                    found.add(owner);
                    // Private lists have a null prototype and no iterator.
                    for (let i = 0; i < owner.length; i++) found.add(owner[i]);
                }
                if (node.kind !== "record" && node.kind !== "array") continue;
                for (const key of Reflect.ownKeys(node.data)) {
                    const child = node.data[key];
                    if (child instanceof OwnedNode && !seen.has(child)) {
                        seen.add(child);
                        stack.push(child);
                    }
                }
            }
            return found.size;
        };
        const counts: number[] = [];
        for (let round = 1; round <= 60; round++) {
            // Each repetition runs in its own task, like an event handler.
            await new Promise((resolve) => setTimeout(resolve, 0));
            store.update((d) => {
                d.files = d.files.filter(() => true);
            });
            expect(store.get().files).toHaveLength(rows);
            if (round === 10 || round === 60) {
                // As in the heap snapshots of the evidence script.
                for (let i = 0; i < 3; i++) {
                    await new Promise((resolve) => setTimeout(resolve, 0));
                    collect();
                }
                counts[round] = ownerObjects();
            }
        }
        console.info(
            `owner references and lists after filter repetitions: 10: ${counts[10]}, 60: ${counts[60]}`,
        );
        expect(counts[60] - counts[10]).toBeLessThanOrEqual(64);
    });
});

// Mulberry32: a small deterministic generator for reproducible seeds.
function random(seed: number) {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

type Path = (string | number)[];

function isContainer(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === "object" &&
        value !== null &&
        (Array.isArray(value) ||
            Object.getPrototypeOf(value) === Object.prototype)
    );
}

function resolve(root: any, path: Path) {
    let value = root;
    for (const key of path) value = value[key];
    return value;
}

function runRandomized(seed: number, operations: number) {
    const next = random(seed);
    const pick = (n: number) => Math.floor(next() * n);
    let counter = 0;
    // The model and the store receive separately built, equal values.
    const fresh = (kind: number, n: number): unknown => {
        switch (kind) {
            case 0:
                return { n, leaf: { v: n } };
            case 1:
                return [n, { v: n }];
            case 2:
                return { n, tags: ["t" + n, n] };
            case 3:
                return new Date(n);
            case 4:
                return new Map([["k", n]]);
            case 5:
                return new Set([n]);
            case 6:
                return Uint8Array.of(n & 255, 0, 0);
            default:
                return { n };
        }
    };
    const initial = () => ({
        rows: [
            { id: 1, p: { v: 0 }, m: { tags: ["a"] } },
            { id: 2, p: { v: 0 }, m: { tags: ["b"] } },
        ],
        flat: [{ v: 1 }, { v: 2 }, { v: 3 }],
        // Composite rows between primitive slots: a cached array whose own
        // slots and children change between reads (an array patch).
        mixed: [{ p: { v: 0 } }, 1, { p: { v: 1 } }, 2],
        dict: { a: { v: 1 }, b: { v: 2 } },
        misc: { at: new Date(0), map: new Map([["k", 1]]) },
    });
    const store = createState<any>(initial());
    let model: any = initial();

    // A random walk from the root to a record or array container.
    const container = (): Path => {
        const path: Path = [];
        let value = model;
        const steps = pick(6);
        for (let i = 0; i < steps; i++) {
            const keys = Object.keys(value).filter((key) =>
                isContainer(value[key]),
            );
            if (!keys.length) break;
            const key = keys[pick(keys.length)];
            path.push(Array.isArray(value) ? Number(key) : key);
            value = value[key];
        }
        return path;
    };
    const anyKey = (value: any) => {
        const keys = Object.keys(value);
        return keys.length ? keys[pick(keys.length)] : undefined;
    };

    // Each operation applies the same change to the model and to a draft.
    type Operation = (root: any) => void;
    const operation = (): Operation | undefined => {
        const at = container();
        const target = resolve(model, at);
        const choice = pick(12);
        const kind = pick(8);
        if (choice <= 2) {
            // Scalar write to an existing or new key.
            const key = Array.isArray(target)
                ? pick(target.length + 1)
                : (anyKey(target) ?? "s");
            const value = counter++;
            return (root) => {
                const owner = resolve(root, at);
                if (Array.isArray(owner) && Number(key) >= owner.length)
                    owner.push(value);
                else owner[key] = value;
            };
        }
        if (choice === 3) {
            const key = Array.isArray(target) ? -1 : "f" + pick(4);
            const n = counter++;
            return (root) => {
                const owner = resolve(root, at);
                const value = fresh(kind, n);
                if (key === -1) owner.push(value);
                else owner[key] = value;
            };
        }
        if (choice === 4) {
            // Remove a slot or key.
            if (Array.isArray(target)) {
                if (!target.length) return undefined;
                const index = pick(target.length);
                const mode = pick(3);
                return (root) => {
                    const owner = resolve(root, at);
                    if (mode === 0) owner.shift();
                    else if (mode === 1) owner.pop();
                    else owner.splice(index, 1);
                };
            }
            const key = anyKey(target);
            if (key === undefined || at.length === 0) return undefined;
            return (root) => {
                delete resolve(root, at)[key];
            };
        }
        if (choice === 5 && Array.isArray(target) && target.length > 1) {
            const reverse = pick(2) === 1;
            return (root) => {
                const owner = resolve(root, at);
                if (reverse) owner.reverse();
                else owner.push(owner.shift());
            };
        }
        if (choice === 6 || choice === 7) {
            // Share or move an object found elsewhere; may create a cycle.
            const from = container();
            if (from.length === 0) return undefined;
            const parent = from.slice(0, -1);
            const key = from[from.length - 1];
            const move = choice === 7;
            const slot = Array.isArray(target) ? -1 : "r" + pick(4);
            return (root) => {
                const owner = resolve(root, at);
                const source = resolve(root, parent);
                const value = source[key];
                if (move) {
                    if (Array.isArray(source)) source.splice(key as number, 1);
                    else delete source[key];
                }
                if (slot === -1) owner.push(value);
                else owner[slot] = value;
            };
        }
        if (choice === 8) {
            // Edit a Map, Set, Date or typed array in place.
            const key = anyKey(target);
            if (key === undefined) return undefined;
            const value = target[key];
            const n = counter++;
            if (value instanceof Map)
                return (root) => {
                    resolve(root, at)[key].set("k" + (n % 3), n);
                };
            if (value instanceof Set)
                return (root) => {
                    resolve(root, at)[key].add(n % 5);
                };
            if (value instanceof Uint8Array)
                return (root) => {
                    resolve(root, at)[key][n % 3] = n & 255;
                };
            if (value instanceof Date)
                return (root) => {
                    resolve(root, at)[key] = new Date(n);
                };
            return undefined;
        }
        if (choice === 9 && Array.isArray(target) && target.length > 2) {
            const index = pick(target.length - 1);
            return (root) => {
                const owner = resolve(root, at);
                const [item] = owner.splice(index, 1);
                owner.splice(index + 1, 0, item);
            };
        }
        return undefined;
    };

    const retained: { snapshot: unknown; copy: unknown }[] = [];
    const counts = {
        update: 0,
        rollback: 0,
        address: 0,
        set: 0,
        read: 0,
        path: 0,
    };
    const nextPath = random(seed + 0x9e3779b9);
    const pathPick = (n: number) => Math.floor(nextPath() * n);
    let unread = 0;
    for (let step = 0; step < operations; step++) {
        const mode = pick(20);
        if (mode === 0) {
            // A rolled back transaction changes nothing.
            const change = operation();
            if (change)
                expect(() =>
                    store.update((d) => {
                        change(d);
                        throw new Error("rollback");
                    }),
                ).toThrow("rollback");
            if (change) counts.rollback++;
        } else if (mode === 1) {
            // Scalar address write into an existing scalar field.
            const at = container();
            const target = resolve(model, at);
            const keys = Object.keys(target).filter(
                (key) =>
                    target[key] === null || typeof target[key] !== "object",
            );
            if (keys.length) {
                const key = keys[pick(keys.length)];
                const value = counter++;
                const write = Array.isArray(target) ? Number(key) : key;
                store.at(...(at as [string]), write as string).set(value);
                target[key] = value;
                counts.address++;
            }
        } else if (mode === 2) {
            // Replace the root, keeping one live subtree.
            const key = anyKey(model);
            if (key !== undefined && isContainer(model[key])) {
                const kind = pick(3);
                const n = counter++;
                store.set({ kept: store.live()[key], extra: fresh(kind, n) });
                model = { kept: model[key], extra: fresh(kind, n) };
                counts.set++;
            }
        } else {
            const change = operation();
            if (change) {
                store.update((d) => change(d));
                change(model);
                counts.update++;
            }
        }
        // Grow back when the graph runs out of containers.
        if (Object.keys(model).length === 0) {
            store.update((d) => {
                d.rows = [{ p: { v: 1 } }];
            });
            model.rows = [{ p: { v: 1 } }];
        }
        // Several commits may pass before the next read.
        if (pick(4) === 0 && unread < 3) {
            unread++;
            continue;
        }
        unread = 0;
        // A path read before the root read. Its own generator keeps the
        // operation sequence of each seed unchanged.
        if (pathPick(3) === 0) {
            const path: Path = [];
            let value = model;
            for (let i = pathPick(4); i > 0; i--) {
                const keys = Object.keys(value).filter((key) =>
                    isContainer(value[key]),
                );
                if (!keys.length) break;
                const key = keys[pathPick(keys.length)];
                path.push(Array.isArray(value) ? Number(key) : key);
                value = value[key];
            }
            if (path.length) {
                expectSame(
                    store.get(...(path as [string])),
                    value,
                    `seed ${seed} step ${step} path ${path.join(".")}`,
                );
                counts.path++;
            }
        }
        const snapshot = store.get();
        counts.read++;
        expectSame(snapshot, model, `seed ${seed} step ${step}`);
        if (pick(10) === 0) {
            retained.push({ snapshot, copy: copyGraph(snapshot) });
            if (retained.length > 6) retained.shift();
        }
        if (step % 25 === 0)
            for (const old of retained)
                expectSame(old.snapshot, old.copy, `retained at ${step}`);
    }
    for (const old of retained) expectSame(old.snapshot, old.copy, "retained");
    return counts;
}

describe("snapshot version reuse against an independent model", () => {
    for (const seed of [1, 2, 3, 4, 5, 6]) {
        test(`seed ${seed}`, () => {
            const counts = runRandomized(seed, 2000);
            // Guard against a generator that silently stops exercising commits.
            expect(counts.update).toBeGreaterThan(800);
            expect(counts.rollback).toBeGreaterThan(20);
            expect(counts.address).toBeGreaterThan(20);
            expect(counts.set).toBeGreaterThan(5);
            expect(counts.read).toBeGreaterThan(1000);
            expect(counts.path).toBeGreaterThan(200);
        });
    }
});
