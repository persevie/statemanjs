import { isFrozenOwnedData, OwnedNode } from "../shared/ownedGraph";

import type { OwnedRecordEdits } from "./ownedRecordEdits";
import { uncurry } from "../shared/nativeCalls";

const isEnumerable = uncurry(Object.prototype.propertyIsEnumerable);

type RecordData = Record<PropertyKey, unknown>;
type Entry = {
    key: PropertyKey;
    value: unknown;
    order: number;
    enumerable: boolean;
};
type Bucket = Map<PropertyKey, Entry>;
// Only current history owns this mutable index. A published view closes over buckets alone.
class Owners {
    declare private readonly rows: Map<PropertyKey, OwnedNode>;
    declare readonly keys: WeakMap<OwnedNode, PropertyKey | Set<PropertyKey>>;

    constructor() {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.rows = new Map();
        this.keys = new WeakMap();
    }

    bind(key: PropertyKey, row: unknown) {
        const before = this.rows.get(key);
        if (before === row) return;
        if (before !== undefined) {
            removeOwner(this.keys, before, key);
            this.rows.delete(key);
        }
        if (!(row instanceof OwnedNode)) return;
        this.rows.set(key, row);
        addOwner(this.keys, row, key);
    }
}
type RowKeys = WeakMap<OwnedNode, PropertyKey | Set<PropertyKey>>;

function addOwner(keys: RowKeys, row: OwnedNode, key: PropertyKey) {
    const found = keys.get(row);
    if (found === undefined) keys.set(row, key);
    else if (found instanceof Set) found.add(key);
    else keys.set(row, new Set([found, key]));
}
function removeOwner(keys: RowKeys, row: OwnedNode, key: PropertyKey) {
    const found = keys.get(row);
    if (found instanceof Set) {
        found.delete(key);
        if (found.size === 1) keys.set(row, found.values().next().value!);
    } else if (found === key) keys.delete(row);
}
const bucketCount = 256;

function slot(key: PropertyKey) {
    const text =
        typeof key === "symbol" ? (key.description ?? "") : String(key);
    let hash = 2166136261;
    for (let i = 0; i < text.length; i++)
        hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
    return hash & (bucketCount - 1);
}

function flat(value: unknown): boolean {
    if (!(value instanceof OwnedNode)) return true;
    return (
        value.kind === "record" &&
        Reflect.ownKeys(value.data).every(
            (key) => !(value.data[key] instanceof OwnedNode),
        )
    );
}

function view(
    buckets: readonly Bucket[],
    proto: object | null,
    nextOrder: number,
) {
    return protectedDictionary(
        proto,
        (key, receiver, target) => {
            const entry = buckets[slot(key)].get(key);
            return entry ? entry.value : Reflect.get(target, key, receiver);
        },
        (key, target) =>
            buckets[slot(key)].has(key) || Reflect.has(target, key),
        (target) => {
            let size = 0;
            for (const bucket of buckets) size += bucket.size;
            // Bound the temporary array even after a long run of deletes and insertions.
            const packed = nextOrder <= 2 * size + 1;
            const entries: Entry[] = packed ? new Array(nextOrder) : [];
            for (const bucket of buckets)
                for (const entry of bucket.values()) {
                    if (packed) entries[entry.order] = entry;
                    else entries.push(entry);
                }
            if (!packed) entries.sort((a, b) => a.order - b.order);
            for (let i = 0; i < entries.length; i++) {
                if (!Object.hasOwn(entries, i)) continue;
                const entry = entries[i];
                if (entry.enumerable) target[entry.key] = entry.value;
                else
                    Object.defineProperty(target, entry.key, {
                        value: entry.value,
                        enumerable: false,
                    });
            }
        },
    );
}

// Reflection requires real own properties on the frozen proxy target.
function protectedDictionary(
    proto: object | null,
    read: (
        key: string | symbol,
        receiver: unknown,
        target: RecordData,
    ) => unknown,
    has: (key: string | symbol, target: RecordData) => boolean,
    fill: (target: RecordData) => void,
) {
    const target: RecordData = Object.create(proto);
    const handler: ProxyHandler<RecordData> = {
        get(_, key, receiver) {
            return read(key, receiver, target);
        },
        has(_, key) {
            return has(key, target);
        },
        ownKeys() {
            materialize();
            return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(_, key) {
            if (!has(key, target)) return undefined;
            materialize();
            return Reflect.getOwnPropertyDescriptor(target, key);
        },
        isExtensible() {
            materialize();
            return false;
        },
        preventExtensions() {
            materialize();
            return true;
        },
        defineProperty(_, key, field) {
            materialize();
            return Reflect.defineProperty(target, key, field);
        },
        deleteProperty(_, key) {
            materialize();
            return Reflect.deleteProperty(target, key);
        },
        setPrototypeOf(_, p) {
            materialize();
            return Reflect.setPrototypeOf(target, p);
        },
        set() {
            return false;
        },
    };
    function materialize() {
        Object.setPrototypeOf(target, null);
        fill(target);
        Object.setPrototypeOf(target, proto);
        Object.freeze(target);
        // The proxy now forwards these operations directly to the frozen target.
        delete handler.get;
        delete handler.has;
        delete handler.ownKeys;
        delete handler.getOwnPropertyDescriptor;
        delete handler.isExtensible;
        delete handler.preventExtensions;
        delete handler.defineProperty;
        delete handler.deleteProperty;
        delete handler.setPrototypeOf;
    }
    return new Proxy(target, handler);
}

export class DictionaryHistory {
    private constructor(
        readonly node: OwnedNode,
        readonly revision: number,
        readonly root: RecordData,
        private readonly key: PropertyKey,
        private readonly buckets: readonly Bucket[],
        private readonly nextOrder: number,
        private owners?: Owners,
    ) {}

    static seed(
        root: OwnedNode,
        expectedDictionary: OwnedNode | undefined,
        revision: number,
        snapshot: RecordData,
    ) {
        if (root.kind !== "record") return;
        const keys = Reflect.ownKeys(root.data);
        if (keys.length !== 1) return;
        const node = root.data[keys[0]];
        if (
            !(node instanceof OwnedNode) ||
            node.kind !== "record" ||
            (expectedDictionary && expectedDictionary !== node)
        )
            return;
        const fields = Reflect.ownKeys(node.data);
        if (fields.length < 128) return;
        const key = keys[0];
        const dictionary = snapshot[key] as RecordData;
        const buckets = Array.from(
            { length: bucketCount },
            () => new Map<PropertyKey, Entry>(),
        );
        const owners = expectedDictionary ? undefined : new Owners();
        for (let order = 0; order < fields.length; order++) {
            const k = fields[order];
            if (!flat(node.data[k])) return;
            owners?.bind(k, node.data[k]);
            const field = Object.getOwnPropertyDescriptor(dictionary, k)!;
            buckets[slot(k)].set(k, {
                key: k,
                value: field.value,
                order,
                enumerable: !!field.enumerable,
            });
        }
        return new DictionaryHistory(
            node,
            revision,
            snapshot,
            key,
            buckets,
            fields.length,
            owners,
        );
    }

    advance(
        keys: readonly PropertyKey[] | Set<PropertyKey>,
        revision: number,
        project: (v: unknown) => unknown,
    ) {
        const buckets = this.buckets.slice();
        let order = this.nextOrder;
        for (const key of keys) {
            const id = slot(key);
            if (buckets[id] === this.buckets[id])
                buckets[id] = new Map(buckets[id]);
            if (!Object.hasOwn(this.node.data, key)) {
                buckets[id].delete(key);
                continue;
            }
            const entry = this.node.data[key];
            if (!flat(entry) || order === Number.MAX_SAFE_INTEGER) return;
            buckets[id].set(key, {
                key,
                value: project(entry),
                order: order++,
                enumerable: true,
            });
        }
        const next = this.next(buckets, order, revision, this.owners);
        if (this.owners)
            for (const key of keys) {
                this.owners.bind(
                    key,
                    Object.hasOwn(this.node.data, key)
                        ? this.node.data[key]
                        : undefined,
                );
            }
        return next;
    }

    private indexOwners(): Owners {
        const owners = new Owners();
        for (const key of Reflect.ownKeys(this.node.data))
            owners.bind(key, this.node.data[key]);
        return owners;
    }

    updateRows(
        rows: Iterable<OwnedNode>,
        revision: number,
        project: (v: unknown) => unknown,
    ) {
        const owners = (this.owners ??= this.indexOwners());
        const buckets = this.buckets.slice();
        for (const row of rows) {
            const keys = owners.keys.get(row);
            if (keys === undefined || !flat(row)) return;
            const value = project(row);
            for (const key of keys instanceof Set ? keys : [keys]) {
                const id = slot(key);
                if (buckets[id] === this.buckets[id])
                    buckets[id] = new Map(buckets[id]);
                const previous = buckets[id].get(key)!;
                buckets[id].set(key, { ...previous, value });
            }
        }
        return this.next(buckets, this.nextOrder, revision, owners);
    }

    private next(
        buckets: Bucket[],
        order: number,
        revision: number,
        owners?: Owners,
    ) {
        const field = Object.getOwnPropertyDescriptor(this.root, this.key)!;
        const root = Object.create(Object.getPrototypeOf(this.root));
        Object.defineProperty(root, this.key, {
            ...field,
            value: view(buckets, this.node.prototype, order),
        });
        return new DictionaryHistory(
            this.node,
            revision,
            Object.freeze(root),
            this.key,
            buckets,
            order,
            owners,
        );
    }
}

// Row-only revisions keep the key set and descriptors of their immutable base.
// The reader closes over published values; the store alone owns the reverse index.
type DictionaryBase = {
    values: RecordData;
    keys: readonly PropertyKey[];
    hidden: readonly PropertyKey[];
};

const deletedEntry = Symbol();
type Addition = { key: PropertyKey; value: unknown; order: number };
type ShapeBucket = Map<PropertyKey, Addition | typeof deletedEntry>;
type Shape = { buckets: readonly ShapeBucket[]; nextOrder: number };

function changedRowsView(
    base: DictionaryBase,
    buckets: readonly Map<PropertyKey, object>[],
    shape?: Shape,
) {
    return protectedDictionary(
        Object.getPrototypeOf(base.values),
        (key, receiver, target) => {
            const id = slot(key);
            const row = buckets[id].get(key);
            if (row !== undefined) return row;
            const edit = shape?.buckets[id].get(key);
            if (edit === deletedEntry)
                return Reflect.get(target, key, receiver);
            return edit ? edit.value : Reflect.get(base.values, key, receiver);
        },
        (key, target) => {
            const edit = shape?.buckets[slot(key)].get(key);
            if (edit === deletedEntry) return Reflect.has(target, key);
            return !!edit || Reflect.has(base.values, key);
        },
        (target) => {
            for (const key of base.keys) target[key] = base.values[key];
            for (const key of base.hidden)
                Object.defineProperty(target, key, { enumerable: false });
            if (shape) {
                const added: Addition[] = [];
                for (const bucket of shape.buckets)
                    for (const [key, edit] of bucket) {
                        delete target[key];
                        if (edit !== deletedEntry) added.push(edit);
                    }
                added.sort((a, b) => a.order - b.order);
                for (const entry of added) target[entry.key] = entry.value;
            }
            for (const bucket of buckets)
                for (const [key, value] of bucket) target[key] = value;
        },
    );
}

export class RowOverlay {
    private constructor(
        readonly node: OwnedNode,
        readonly revision: number,
        readonly root: RecordData,
        private readonly key: PropertyKey,
        private readonly base: DictionaryBase,
        private readonly owners: RowKeys,
        private readonly buckets: readonly Map<PropertyKey, object>[],
        private readonly shape?: Shape,
    ) {}

    static seed(
        root: OwnedNode,
        previous: unknown,
        row: OwnedNode,
        revision: number,
        project: (v: unknown) => unknown,
    ) {
        if (root.kind !== "record" || !previous || typeof previous !== "object")
            return;
        const rootKeys = Reflect.ownKeys(root.data);
        if (rootKeys.length !== 1) return;
        const key = rootKeys[0];
        const node = root.data[key];
        if (!(node instanceof OwnedNode) || node.kind !== "record") return;
        const keys = Reflect.ownKeys(node.data);
        if (keys.length < 128) return;
        const owners: RowKeys = new WeakMap();
        const hidden: PropertyKey[] = [];
        for (const k of keys) {
            if (!isEnumerable(node.data, k)) hidden.push(k);
            const value = node.data[k];
            if (!(value instanceof OwnedNode)) continue;
            // An unchanged record backing frozen by the projector contains only scalars.
            if (
                value.kind !== "record" ||
                (value !== row && !isFrozenOwnedData(value.data))
            )
                return;
            addOwner(owners, value, k);
        }
        const base = {
            values: (previous as RecordData)[key] as RecordData,
            keys,
            hidden,
        };
        const empty = new Map<PropertyKey, object>();
        const buckets =
            Array<Map<PropertyKey, object>>(bucketCount).fill(empty);
        const seed = new RowOverlay(
            node,
            revision - 1,
            previous as RecordData,
            key,
            base,
            owners,
            buckets,
        );
        return seed.updateRows([row], revision, project);
    }

    applyStructuralEdit(edit: OwnedRecordEdits) {
        const data = this.node.data;
        const keys = edit.keys();
        const previous = keys.map((key) =>
            Object.hasOwn(data, key) ? data[key] : undefined,
        );
        edit.apply(data);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const before = previous[i];
            if (before instanceof OwnedNode)
                removeOwner(this.owners, before, key);
            if (Object.hasOwn(data, key) && data[key] instanceof OwnedNode)
                addOwner(this.owners, data[key], key);
        }
    }

    advance(
        keys: Iterable<PropertyKey>,
        revision: number,
        project: (v: unknown) => unknown,
    ) {
        const previous = this.shape?.buckets;
        const shapes = previous
            ? previous.slice()
            : Array<ShapeBucket>(bucketCount).fill(new Map());
        let nextOrder = this.shape?.nextOrder ?? 0;
        const rows = this.buckets.slice();
        for (const key of keys) {
            const id = slot(key);
            if (rows[id].has(key)) {
                if (rows[id] === this.buckets[id]) rows[id] = new Map(rows[id]);
                rows[id].delete(key);
            }
            if (previous ? previous[id] === shapes[id] : shapes[id].size === 0)
                shapes[id] = new Map(shapes[id]);
            if (Object.hasOwn(this.node.data, key)) {
                const value = this.node.data[key];
                if (!flat(value) || nextOrder === Number.MAX_SAFE_INTEGER)
                    return;
                shapes[id].set(key, {
                    key,
                    value: project(value),
                    order: nextOrder++,
                });
            } else if (Object.hasOwn(this.base.values, key))
                shapes[id].set(key, deletedEntry);
            else shapes[id].delete(key);
        }
        return this.next(rows, revision, { buckets: shapes, nextOrder });
    }

    updateRows(
        rows: Iterable<OwnedNode>,
        revision: number,
        project: (v: unknown) => unknown,
    ) {
        const buckets = this.buckets.slice();
        for (const row of rows) {
            const keys = this.owners.get(row);
            if (keys === undefined || !flat(row)) return;
            const value = project(row) as object;
            for (const key of keys instanceof Set ? keys : [keys]) {
                const id = slot(key);
                if (buckets[id] === this.buckets[id])
                    buckets[id] = new Map(buckets[id]);
                buckets[id].set(key, value);
            }
        }
        return this.next(buckets, revision, this.shape);
    }

    private next(
        buckets: Map<PropertyKey, object>[],
        revision: number,
        shape?: Shape,
    ) {
        const field = Object.getOwnPropertyDescriptor(this.root, this.key)!;
        const root = Object.create(Object.getPrototypeOf(this.root));
        Object.defineProperty(root, this.key, {
            ...field,
            value: changedRowsView(this.base, buckets, shape),
        });
        return new RowOverlay(
            this.node,
            revision,
            Object.freeze(root),
            this.key,
            this.base,
            this.owners,
            buckets,
            shape,
        );
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(Owners.prototype, null);
Object.setPrototypeOf(DictionaryHistory.prototype, null);
Object.setPrototypeOf(RowOverlay.prototype, null);
