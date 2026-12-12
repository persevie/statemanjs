/* eslint-disable @typescript-eslint/no-explicit-any -- internal native receivers have heterogeneous brands. */
import { uncurry } from "./nativeCalls";

type Kind =
    | "record"
    | "array"
    | "map"
    | "set"
    | "date"
    | "buffer"
    | "typed"
    | "data";

type ByteView = {
    buffer: OwnedNode;
    construct: new (buffer: ArrayBuffer, offset: number, length: number) => any;
    offset: number;
    length: number;
};

// Parents whose cached snapshot versions embed a node (see `OwnedNode.owner`).
export type SnapshotOwner =
    | OwnedNode
    | WeakRef<OwnedNode>
    | WeakRef<OwnedNode>[];

export class OwnedNode {
    declare live: object | undefined;
    // Only the store's root snapshot reader (ownedSnapshot.ts) reads `reuse`
    // and registers owners. Both are assigned in the constructor, so every
    // node keeps one shape.
    // Snapshot reuse state of a record or array: none, the version built for
    // the current edges, or a sentinel for "dirty" or "never reusable".
    declare reuse: OwnedNode | undefined;
    // The single parent while this node has had one edge and no view a user
    // can hold (strong mode). Afterwards weak references, or `noOwners`.
    declare owner: SnapshotOwner | undefined;
    // The persistent update draft (ownedViews.ts), created on first use.
    declare draft: DraftHandle | undefined;

    constructor(
        readonly graph: OwnedGraph,
        readonly kind: Kind,
        readonly prototype: object | null,
        public data: any,
        readonly bytes?: ByteView,
    ) {
        // Plain assignments: the prototype is null, so no setter intercepts them.
        this.live = undefined;
        this.reuse = undefined;
        this.owner = undefined;
        this.draft = undefined;
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(OwnedNode.prototype, null);

// One dense live view per buffer backing (ownedViews.ts). A replaced backing
// retires it permanently (null). Only buffer nodes have one, so it is kept
// beside the node instead of in a field every node would carry.
export type IndexedView = {
    changed(offset: number, width: number): void;
    release(): void;
};
const indexedViews = new WeakMap<OwnedNode, IndexedView | null>();
export function indexedViewOf(buffer: OwnedNode) {
    return indexedViews.get(buffer);
}
export function setIndexedView(
    buffer: OwnedNode,
    view: IndexedView | null | undefined,
) {
    if (view === undefined) indexedViews.delete(buffer);
    else indexedViews.set(buffer, view);
}

// A node has one draft for its whole life. Its handler is also its handle:
// `scope` is the update that issued it last, so a draft kept from an earlier
// update is rejected until the current update reaches the same node.
export type DraftHandle = {
    readonly node: OwnedNode;
    scope: object;
    readonly view: object;
    scalarRecord?: never;
};
type Handle =
    | { node: OwnedNode; scope?: undefined; scalarRecord?: true }
    | DraftHandle;
const handles = new WeakMap<object, Handle | OwnedGraph>();
// Selecting a published scalar record needs its status. Resolve its node only on import.
export function registeredViewStatus(
    value: object,
): "owned" | "draft" | undefined {
    const registered = handles.get(value);
    if (registered instanceof OwnedGraph) return "owned";
    if (registered) return registered.scope ? "draft" : "owned";
    return undefined;
}

export function recognizeHandle(value: unknown): Handle | undefined {
    if (value === null || typeof value !== "object") return undefined;
    const registered = handles.get(value);
    if (!(registered instanceof OwnedGraph)) return registered;
    const node = new OwnedNode(
        registered,
        "record",
        Object.getPrototypeOf(value),
        value,
    );
    node.live = value;
    // A user can hold the published value and therefore this node.
    node.owner = noOwners;
    const handle: Handle = { node, scalarRecord: true };
    handles.set(value, handle);
    return handle;
}
export function registerOwnedView(view: object, node: OwnedNode) {
    handles.set(view, { node, scope: undefined });
}

export function registerDraftView(handle: DraftHandle) {
    handles.set(handle.view, handle);
}

export function hasOwnedView(value: object) {
    return handles.has(value);
}

export function publishScalarRecord(graph: OwnedGraph, data: object) {
    const frozen = freezeOwnedData(data);
    handles.set(frozen, graph);
    return frozen;
}

// These operations certify or protect backings that must remain private.
export const freezeOwnedData = Object.freeze;
export const sealOwnedData = Object.seal;
export const isFrozenOwnedData = Object.isFrozen;
export const isSealedOwnedData = Object.isSealed;

const typedProto = Object.getPrototypeOf(Uint8Array.prototype);
const typedBuffer = getter(typedProto, "buffer");
const typedOffset = getter(typedProto, "byteOffset");
const typedLength = getter(typedProto, "length");
const dataBuffer = getter(DataView.prototype, "buffer");
const dataOffset = getter(DataView.prototype, "byteOffset");
const dataLength = getter(DataView.prototype, "byteLength");
const arrayBufferLength = getter(ArrayBuffer.prototype, "byteLength");
const resizableGetter = Object.getOwnPropertyDescriptor(
    ArrayBuffer.prototype,
    "resizable",
)?.get;
const resizable = resizableGetter && uncurry(resizableGetter);
const isEnumerable = uncurry(Object.prototype.propertyIsEnumerable);
const dateTime = uncurry(Date.prototype.getTime);
const mapEntries = uncurry(Map.prototype.entries);
const setValues = uncurry(Set.prototype.values);
const copyArray = Array.from;
const NativeArray = Array;
const arrayPrototype = Array.prototype;
const objectPrototype = Object.prototype;
const getArrayPrototype = Object.getPrototypeOf;
const ownSlotKeys = Reflect.ownKeys;
const enumerableSlotKeys = Object.keys;
const ownsProperty = Object.hasOwn;
const sliceArray = uncurry(arrayPrototype.slice);
export const nativeArrayFrom = Array.from.bind(NativeArray);
const arrayValues = Array.prototype.values;
const ownDescriptor = Object.getOwnPropertyDescriptor;
const setPrototype = Object.setPrototypeOf;
const iteratorPrototype = Object.getPrototypeOf(uncurry(arrayValues)([]));
const iteratorNext = ownDescriptor(iteratorPrototype, "next")?.value;
const nativeSpecies = ownDescriptor(NativeArray, Symbol.species)?.get;

export function hasUnindexedPrototype(prototype: object | null) {
    if (prototype === null) return true;
    if (
        prototype !== arrayPrototype ||
        arrayPrototype.length !== 0 ||
        getArrayPrototype(arrayPrototype) !== objectPrototype
    )
        return false;
    const keys = ownSlotKeys(objectPrototype);
    for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (typeof key !== "string") continue;
        const index = +key;
        if (index >>> 0 === index && index !== 0xffffffff && `${index}` === key)
            return false;
    }
    return true;
}

export function hasOrdinaryArraySemantics(prototype: object | null) {
    return hasUnindexedPrototype(prototype) && hasNativeArraySpecies(prototype);
}

// Array methods that create a result (splice) use the native constructor.
export function hasNativeArraySpecies(prototype: object | null) {
    if (prototype === null) return true;
    if (prototype !== arrayPrototype) return false;
    const constructor = ownDescriptor(arrayPrototype, "constructor");
    const species = ownDescriptor(NativeArray, Symbol.species);
    return (
        constructor !== undefined &&
        ownsProperty(constructor, "value") &&
        constructor.value === NativeArray &&
        species !== undefined &&
        ownsProperty(species, "get") &&
        species.get === nativeSpecies
    );
}

export function copyDenseOwnedArray(
    source: readonly unknown[],
    prototype: object | null,
) {
    if (
        prototype === arrayPrototype &&
        ownDescriptor(arrayPrototype, Symbol.iterator)?.value === arrayValues &&
        ownDescriptor(iteratorPrototype, "next")?.value === iteratorNext
    )
        return nativeArrayFrom(source);

    // All source indexes are own data slots. A bare target prevents inherited
    // setters from affecting the copy when native iteration is unavailable.
    const result = new NativeArray(source.length);
    setPrototype(result, null);
    for (let index = 0; index < source.length; index++)
        result[index] = source[index];
    if (prototype !== null) setPrototype(result, prototype);
    return result;
}
// A numeric proof records the only missing index of an otherwise dense backing.
const denseArrayBackings = new WeakMap<object, boolean | number>();

export function hasKnownDenseSlots(backing: readonly unknown[]) {
    return denseArrayBackings.get(backing) === true;
}

export function knownOwnedArrayGap(backing: readonly unknown[]) {
    const shape = denseArrayBackings.get(backing);
    return typeof shape === "number" ? shape : undefined;
}

export function isDenseOwnedArray(backing: readonly unknown[]) {
    const known = denseArrayBackings.get(backing);
    if (known !== undefined) return known === true;
    const keys = ownSlotKeys(backing);
    const { length } = backing;
    // Array indices precede length. Exact count and enumerability exclude extra keys, holes and hidden indices.
    const dense =
        keys.length === length + 1 &&
        keys[length] === "length" &&
        enumerableSlotKeys(backing).length === length;
    denseArrayBackings.set(backing, dense);
    return dense;
}

function rememberImportedArrayGap(backing: readonly unknown[]) {
    const keys = ownSlotKeys(backing);
    const { length } = backing;
    if (
        keys.length !== length ||
        keys[length - 1] !== "length" ||
        enumerableSlotKeys(backing).length !== length - 1
    )
        return;

    let first = 0;
    let last = length - 1;
    // Every key after the gap is one larger than its position.
    while (first < last) {
        const middle = first + ((last - first) >>> 1);
        if (keys[middle] === `${middle}`) first = middle + 1;
        else last = middle;
    }
    denseArrayBackings.set(backing, first);
}

export function invalidateDenseOwnedArray(backing: readonly unknown[]) {
    denseArrayBackings.delete(backing);
}

export function rememberOwnedArrayDeletion(
    backing: readonly unknown[],
    key: PropertyKey,
) {
    const index = typeof key === "string" ? +key : -1;
    if (
        index >>> 0 === index &&
        index < backing.length &&
        key === `${index}` &&
        denseArrayBackings.get(backing) === true
    )
        denseArrayBackings.set(backing, index);
    else invalidateDenseOwnedArray(backing);
}

export function shiftOwnedArrayGap(backing: readonly unknown[]) {
    const gap = denseArrayBackings.get(backing);
    if (typeof gap === "number")
        denseArrayBackings.set(backing, gap === 0 ? true : gap - 1);
}

export function resizeOwnedArray(backing: unknown[], length: number) {
    const grown = length > backing.length;
    backing.length = length;
    if (grown) invalidateDenseOwnedArray(backing);
    else {
        const gap = denseArrayBackings.get(backing);
        if (typeof gap === "number" && length <= gap)
            denseArrayBackings.set(backing, true);
    }
}

const typedConstructors = new Map<object | null, ByteView["construct"]>(
    [
        Int8Array,
        Uint8Array,
        Uint8ClampedArray,
        Int16Array,
        Uint16Array,
        Int32Array,
        Uint32Array,
        Float32Array,
        Float64Array,
        BigInt64Array,
        BigUint64Array,
        typeof Float16Array === "undefined" ? undefined : Float16Array,
    ]
        .filter((type) => type !== undefined)
        .map((type) => [type!.prototype, type!] as const),
);

function getter(prototype: object, key: string) {
    return uncurry(Object.getOwnPropertyDescriptor(prototype, key)!.get!);
}

function emptyRecord(kind: Kind, prototype: object | null, length: number) {
    if (kind !== "array") return Object.create(prototype);
    const array = new Array(length);
    if (prototype === null) Object.setPrototypeOf(array, null);
    return array;
}

export function defineOwnedData(
    target: object,
    key: PropertyKey,
    value: unknown,
    enumerable = true,
) {
    Object.defineProperty(target, key, {
        value,
        enumerable,
        writable: true,
        configurable: true,
    });
}

function copyBuffer(source: ArrayBuffer) {
    if (resizable?.(source))
        throw new TypeError("Resizable byte storage is unsupported in state");
    const result = new ArrayBuffer(arrayBufferLength(source));
    new Uint8Array(result).set(new Uint8Array(source));
    return result;
}

export function equalBuffers(left: ArrayBuffer, right: ArrayBuffer) {
    const length: number = arrayBufferLength(left);
    if (length !== arrayBufferLength(right)) return false;
    const words = Math.floor(length / Uint32Array.BYTES_PER_ELEMENT);
    if (words) {
        const a = new Uint32Array(left, 0, words);
        const b = new Uint32Array(right, 0, words);
        for (let index = 0; index < words; index++)
            if (a[index] !== b[index]) return false;
    }
    const offset = words * Uint32Array.BYTES_PER_ELEMENT;
    if (offset < length) {
        const a = new Uint8Array(left, offset);
        const b = new Uint8Array(right, offset);
        for (let index = 0; index < length - offset; index++)
            if (a[index] !== b[index]) return false;
    }
    return true;
}

function checkNativeFields(source: object, kind: Kind, length?: number) {
    const keys = Reflect.ownKeys(source);
    if (kind === "typed" ? keys.length === length : keys.length === 0) return;
    throw new TypeError(
        "Custom properties on native state objects are unsupported in privately owned state",
    );
}

type PendingOwnedImport = {
    internal: boolean;
    data: any;
    node: OwnedNode;
    next?: PendingOwnedImport;
};

type PreparedComputedRecord = {
    target: Record<PropertyKey, unknown>;
    keys: readonly PropertyKey[];
    next: number;
    field: PropertyDescriptor;
};

// The state of one `acquireObject` call. The take functions live at module
// level: a nested closure is parsed again at its first call.
type Acquisition = {
    readonly graph: OwnedGraph;
    readonly scope: object | undefined;
    readonly initial: boolean;
    readonly seen: Map<object, OwnedNode>;
    pending: PendingOwnedImport | undefined;
};

function takeValue(a: Acquisition, value: unknown, internal = false): any {
    if (typeof value === "function")
        throw new TypeError("Expected data, not a callable state value");
    return value !== null && typeof value === "object"
        ? takeObject(a, value, internal)
        : value;
}

// Returning a node that already exists creates another edge to it.
function takeFrozenRecord(a: Acquisition, record: object): OwnedNode {
    const known = a.seen.get(record);
    if (known) {
        weakenOwner(known);
        return known;
    }
    // Historical records contain only scalar slots. Each destination
    // still gets an independent live node and clones before writing.
    const node = new OwnedNode(
        a.graph,
        "record",
        Object.getPrototypeOf(record),
        record,
    );
    a.seen.set(record, node);
    return node;
}

function takeObject(
    a: Acquisition,
    value: object,
    internal: boolean,
    knownPrototype?: object | null,
): OwnedNode {
    const internalNode =
        internal && value instanceof OwnedNode ? value : undefined;
    let handle: Handle | undefined;
    if (!internalNode) {
        const registered = handles.get(value);
        if (registered instanceof OwnedGraph) {
            if (a.initial && registered !== a.graph)
                return takeFrozenRecord(a, value);
            handle = recognizeHandle(value);
        } else {
            if (
                a.initial &&
                registered?.scalarRecord &&
                registered.node.graph !== a.graph
            )
                return takeFrozenRecord(a, value);
            handle = registered;
        }
    }
    if (handle?.scope && handle.scope !== a.scope)
        throw new TypeError("A draft can only be used by its active update");
    const original = internalNode ?? handle?.node;
    if (original?.graph === a.graph) {
        weakenOwner(original);
        return original;
    }
    const key = original ?? value;
    const known = a.seen.get(key);
    if (known) {
        weakenOwner(known);
        return known;
    }
    const data = original ? original.data : value;
    const prototype = original
        ? original.prototype
        : knownPrototype === undefined
          ? Object.getPrototypeOf(data)
          : knownPrototype;
    let node: OwnedNode;
    if (original?.bytes) {
        const bytes = {
            ...original.bytes,
            buffer: takeValue(a, original.bytes.buffer, true),
        };
        node = new OwnedNode(
            a.graph,
            original.kind,
            prototype,
            undefined,
            bytes,
        );
    } else if (prototype === Object.prototype) {
        node = new OwnedNode(a.graph, "record", prototype, {});
    } else if (
        typedConstructors.has(prototype) ||
        prototype === DataView.prototype
    ) {
        const dataView = prototype === DataView.prototype;
        const length: number = (dataView ? dataLength : typedLength)(data);
        checkNativeFields(data, dataView ? "data" : "typed", length);
        const bytes = {
            buffer: takeValue(a, (dataView ? dataBuffer : typedBuffer)(data)),
            offset: (dataView ? dataOffset : typedOffset)(data),
            construct: dataView ? DataView : typedConstructors.get(prototype)!,
            length,
        };
        node = new OwnedNode(
            a.graph,
            dataView ? "data" : "typed",
            prototype,
            undefined,
            bytes,
        );
    } else if (
        Array.isArray(data) &&
        (prototype === Array.prototype || prototype === null)
    ) {
        const length = ownDescriptor(data, "length")?.value;
        if (typeof length !== "number" || length >>> 0 !== length)
            throw new TypeError("Invalid array length");
        node = new OwnedNode(
            a.graph,
            "array",
            prototype,
            emptyRecord("array", prototype, length),
        );
    } else if (prototype === Map.prototype || prototype === Set.prototype) {
        const kind = prototype === Map.prototype ? "map" : "set";
        checkNativeFields(data, kind);
        node = new OwnedNode(
            a.graph,
            kind,
            prototype,
            kind === "map" ? new Map() : new Set(),
        );
    } else if (
        prototype === Date.prototype ||
        prototype === ArrayBuffer.prototype
    ) {
        const kind = prototype === Date.prototype ? "date" : "buffer";
        checkNativeFields(data, kind);
        node = new OwnedNode(
            a.graph,
            kind,
            prototype,
            kind === "date" ? new Date(dateTime(data)) : copyBuffer(data),
        );
    } else if (prototype === null) {
        node = new OwnedNode(
            a.graph,
            "record",
            prototype,
            emptyRecord("record", prototype, 0),
        );
    } else {
        throw new TypeError("Unsupported state type in privately owned state");
    }
    a.seen.set(key, node);
    if (
        node.kind === "map" ||
        node.kind === "set" ||
        node.kind === "record" ||
        node.kind === "array"
    )
        a.pending = {
            internal: original !== undefined,
            data,
            node,
            next: a.pending,
        };
    return node;
}

export class OwnedGraph {
    acquireInitial(input: unknown) {
        return this.acquire(input, undefined, true);
    }

    acquire(input: unknown, scope?: object, initial = false) {
        if (typeof input === "object" && input !== null)
            return this.acquireObject(input, scope, initial);
        if (typeof input === "function")
            throw new TypeError("Expected data, not a callable state value");
        return input;
    }

    // The caller has already checked for registered views.
    acquireComputedResult(source: object) {
        const prototype = Object.getPrototypeOf(source);
        if (
            (prototype !== Object.prototype && prototype !== null) ||
            Array.isArray(source)
        )
            return this.acquireObject(source, undefined, false, prototype);

        const target: Record<PropertyKey, unknown> = Object.create(prototype);
        const keys = Reflect.ownKeys(source);
        for (let i = 0; i < keys.length; i++) {
            const key = keys[i];
            const field = ownDescriptor(source, key);
            if (!field || !ownsProperty(field, "value"))
                throw new TypeError("Expected own data properties");
            const value: unknown = field.value;
            if (
                (typeof value === "object" && value !== null) ||
                typeof value === "function"
            )
                return this.acquireObject(source, undefined, false, prototype, {
                    target,
                    keys,
                    next: i,
                    field,
                });
            if (field.enumerable && !(key in target)) target[key] = value;
            else defineOwnedData(target, key, value, field.enumerable);
        }
        return publishScalarRecord(this, target);
    }

    private acquireObject(
        input: object,
        scope: object | undefined,
        initial: boolean,
        observedPrototype?: object | null,
        prefix?: PreparedComputedRecord,
    ): any {
        const a: Acquisition = {
            graph: this,
            scope,
            initial,
            seen: new Map(),
            pending: undefined,
        };
        let root: OwnedNode;
        if (prefix) {
            // Seed the root before discovering children, including a cycle
            // that points back to the external result from the first field.
            const { target, keys, next, field } = prefix;
            root = new OwnedNode(this, "record", observedPrototype!, target);
            a.seen.set(input, root);
            for (let i = next; i < keys.length; i++) {
                const key = keys[i];
                const descriptor =
                    i === next ? field : ownDescriptor(input, key);
                if (!descriptor || !ownsProperty(descriptor, "value"))
                    throw new TypeError("Expected own data properties");
                const value = takeValue(a, descriptor.value);
                if (descriptor.enumerable && !(key in target))
                    target[key] = value;
                else defineOwnedData(target, key, value, descriptor.enumerable);
            }
        } else root = takeObject(a, input, false, observedPrototype);
        while (a.pending) {
            const { internal, data, node, next } = a.pending;
            a.pending = next;
            if (node.kind === "map") {
                for (const [k, v] of mapEntries(data) as Iterable<
                    [unknown, unknown]
                >)
                    node.data.set(
                        takeValue(a, k, internal),
                        takeValue(a, v, internal),
                    );
            } else if (node.kind === "set") {
                for (const v of setValues(data) as Iterable<unknown>)
                    node.data.add(takeValue(a, v, internal));
            } else {
                const target = node.data;
                const record = node.kind === "record";
                if (
                    !record &&
                    internal &&
                    denseArrayBackings.get(data) === true
                ) {
                    // Registered views resolve to owned data, with own slots
                    // only. Copy values in index order through the same graph.
                    const range = { __proto__: null, length: target.length };
                    const entries = copyArray(range, (_, i) =>
                        takeValue(a, data[i], true),
                    );
                    if (node.prototype === null)
                        Object.setPrototypeOf(entries, null);
                    node.data = entries;
                    denseArrayBackings.set(entries, true);
                    continue;
                }
                const keys = ownSlotKeys(data);
                if (
                    !record &&
                    keys.length === target.length + 1 &&
                    keys[target.length] === "length"
                ) {
                    const range = { __proto__: null, length: target.length };
                    let dense = true;
                    let hidden: Set<PropertyKey> | undefined;
                    const entries = copyArray(range, (_, i) => {
                        const key = keys[i];
                        const descriptor = internal
                            ? undefined
                            : ownDescriptor(data, key);
                        if (
                            !internal &&
                            (!descriptor || !ownsProperty(descriptor, "value"))
                        )
                            throw new TypeError("Expected own data properties");
                        const enumerable = internal
                            ? isEnumerable(data, key)
                            : descriptor!.enumerable;
                        if (!enumerable) (hidden ??= new Set()).add(key);
                        if (!enumerable || key !== String(i)) dense = false;
                        return takeValue(
                            a,
                            internal ? data[key] : descriptor!.value,
                            internal,
                        );
                    });
                    if (dense) {
                        if (node.prototype === null)
                            Object.setPrototypeOf(entries, null);
                        node.data = entries;
                        denseArrayBackings.set(entries, true);
                        if (internal) denseArrayBackings.set(data, true);
                    } else {
                        for (let i = 0; i < entries.length; i++) {
                            const key = keys[i];
                            defineOwnedData(
                                target,
                                key,
                                entries[i],
                                !hidden?.has(key),
                            );
                        }
                    }
                    continue;
                }
                let scalar = record && scope === undefined && keys.length > 0;
                for (const k of keys) {
                    if (node.kind === "array" && k === "length") continue;
                    const descriptor = ownDescriptor(data, k);
                    if (!descriptor || !ownsProperty(descriptor, "value"))
                        throw new TypeError("Expected own data properties");
                    const value = takeValue(a, descriptor.value, internal);
                    if (scalar && value instanceof OwnedNode) scalar = false;
                    // Assignment creates an ordinary own slot only when no prototype field can intercept it.
                    if (record && descriptor.enumerable && !(k in target))
                        target[k] = value;
                    else
                        defineOwnedData(
                            target,
                            k,
                            value,
                            descriptor.enumerable,
                        );
                }
                // Only drafts can change this shape. An address can still
                // replace the value of an existing scalar slot in place.
                if (scalar) sealOwnedData(target);
                else if (!record && keys.length === target.length)
                    rememberImportedArrayGap(target);
            }
        }
        return root;
    }
}

// Strong and weak owner modes. A strong owner is safe only while the
// child is reachable through that parent alone: then both become garbage
// together. A second edge to an existing node, or a view a user can hold,
// switches the child to weak references for good.
const OwnerReference = typeof WeakRef === "function" ? WeakRef : undefined;
// Without WeakRef the snapshot reader keeps no owners at all.
export const canWeakenOwners = OwnerReference !== undefined;
// Bound at load time, so later prototype edits cannot observe owned nodes.
export const derefOwner = (OwnerReference &&
    uncurry(OwnerReference.prototype.deref)) as (
    reference: WeakRef<OwnedNode>,
) => OwnedNode | undefined;
// Children of one parent are usually registered in a row; they share one reference.
let lastOwnerReference: WeakRef<OwnedNode> | undefined;

export function ownerReference(parent: OwnedNode) {
    const last = lastOwnerReference;
    if (last !== undefined && derefOwner(last) === parent) return last;
    return (lastOwnerReference = new OwnerReference!(parent));
}

export function weakenOwner(node: OwnedNode) {
    const owner = node.owner;
    if (owner === undefined) node.owner = noOwners;
    else if (owner instanceof OwnedNode && owner !== noOwners)
        node.owner = ownerReference(owner);
}

// Weak mode without a registered owner. Never a real parent.
export const noOwners = new OwnedNode(
    new OwnedGraph(),
    "record",
    null,
    undefined,
);

function copySparseOwnedArray(source: any, prototype: object | null) {
    const gap = denseArrayBackings.get(source);
    if (typeof gap === "number" && hasOrdinaryArraySemantics(prototype)) {
        const copy = sliceArray(source);
        if (prototype === null) setPrototype(copy, null);
        denseArrayBackings.set(copy, gap);
        return copy;
    }

    // Own enumerable slots can be installed without inherited setters.
    const copy = new NativeArray(source.length);
    setPrototype(copy, null);
    const slots = copy as unknown as Record<PropertyKey, unknown>;
    const keys = ownSlotKeys(source);
    let deferred: PropertyKey | undefined;
    let manyHidden = false;
    for (let index = 0; index < keys.length; index++) {
        const key = keys[index];
        if (key === "length") continue;
        const value = source[key];
        if (isEnumerable(source, key)) slots[key] = value;
        else if (manyHidden) defineOwnedData(copy, key, value, false);
        else if (deferred === undefined) {
            deferred = key;
            slots[key] = value;
        } else {
            // Limit delayed descriptor work to the first hidden slot.
            // Once a second is observed, define each hidden slot directly.
            defineOwnedData(copy, deferred, slots[deferred], false);
            defineOwnedData(copy, key, value, false);
            deferred = undefined;
            manyHidden = true;
        }
    }
    if (deferred !== undefined)
        defineOwnedData(copy, deferred, slots[deferred], false);
    if (prototype !== null) setPrototype(copy, prototype);
    if (typeof gap === "number") denseArrayBackings.set(copy, gap);
    return copy;
}

export function cloneBacking(node: OwnedNode) {
    const source = node.data;
    if (node.kind === "array" && isDenseOwnedArray(source)) {
        const copy = copyDenseOwnedArray(source, node.prototype);
        // The draft writer drops this proof on edits that may change the shape.
        denseArrayBackings.set(copy, true);
        return copy;
    }
    switch (node.kind) {
        case "array":
            return copySparseOwnedArray(source, node.prototype);
        case "map":
            return new Map(source);
        case "set":
            return new Set(source);
        case "date":
            return new Date(dateTime(source));
        case "buffer":
            return copyBuffer(source);
        default: {
            const record = node.kind === "record";
            // Match acquisition so frozen ordinary records retain their shape after edits.
            const copy =
                record && node.prototype === Object.prototype
                    ? {}
                    : emptyRecord(node.kind, node.prototype, source.length);
            for (const key of Reflect.ownKeys(source)) {
                if (!record && key === "length") continue;
                // Ownership normalizes all own backing fields to data slots.
                const enumerable = isEnumerable(source, key);
                const value = source[key];
                if (record && enumerable && !(key in copy)) copy[key] = value;
                else defineOwnedData(copy, key, value, enumerable);
            }
            return copy;
        }
    }
}

export function copyOwned(input: unknown, seen = new Map<object, any>()) {
    const queue: OwnedNode[] = [];
    setPrototype(queue, null);
    function take(value: unknown): any {
        const node =
            value instanceof OwnedNode ? value : recognizeHandle(value)?.node;
        if (!node) return value;
        if (seen.has(node)) return seen.get(node);
        const bytes = node.bytes;
        const copy = bytes
            ? new bytes.construct(
                  take(bytes.buffer),
                  bytes.offset,
                  bytes.length,
              )
            : node.kind === "record" || node.kind === "array"
              ? emptyRecord(node.kind, node.prototype, node.data.length)
              : node.kind === "map"
                ? new Map()
                : node.kind === "set"
                  ? new Set()
                  : cloneBacking(node);
        seen.set(node, copy);
        if (
            node.kind === "map" ||
            node.kind === "set" ||
            node.kind === "record" ||
            node.kind === "array"
        )
            queue[queue.length] = node;
        return copy;
    }
    const result = take(input);
    while (queue.length) {
        const node = queue[queue.length - 1];
        queue.length--;
        const target = seen.get(node);
        if (node.kind === "map") {
            for (const [k, v] of node.data) target.set(take(k), take(v));
        } else if (node.kind === "set") {
            for (const v of node.data) target.add(take(v));
        } else {
            for (const key of Reflect.ownKeys(node.data)) {
                if (node.kind === "array" && key === "length") continue;
                const field = Object.getOwnPropertyDescriptor(node.data, key)!;
                defineOwnedData(
                    target,
                    key,
                    take(field.value),
                    field.enumerable,
                );
            }
        }
    }
    return result;
}
