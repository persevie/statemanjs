/* eslint-disable @typescript-eslint/no-explicit-any -- native method wrappers use runtime argument lists. */
import {
    cloneBacking,
    defineOwnedData,
    hasNativeArraySpecies,
    hasUnindexedPrototype,
    indexedViewOf,
    invalidateDenseOwnedArray,
    isDenseOwnedArray,
    OwnedNode,
    OwnedGraph,
    recognizeHandle,
    registerOwnedView,
    registerDraftView,
    type DraftHandle,
    rememberOwnedArrayDeletion,
    setIndexedView,
    resizeOwnedArray,
    shiftOwnedArrayGap,
    weakenOwner,
} from "../shared/ownedGraph";
import { typedCallbacks, visitTypedArray } from "../shared/typedIteration";
import { applyFunction, callFunction, uncurry } from "../shared/nativeCalls";

import {
    OwnedByteEdit,
    OwnedDataViewEdit,
    dataViewSetter,
    dataViewReader,
    type DataSetter,
    observeBuffer,
    withObservedBuffer,
} from "./ownedByteEdit";
import { OwnedArrayAppend } from "./ownedArrayAppend";
import { OwnedFieldEdit } from "./ownedFieldEdit";
import { OwnedRecordEdits } from "./ownedRecordEdits";
import {
    type CollectionVersion,
    recordCollectionEdit,
} from "./ownedCollectionVersions";

const nativeTyped = Object.getPrototypeOf(Uint8Array.prototype);
const typedSlice = nativeTyped.slice;
const descriptor = Object.getOwnPropertyDescriptor;
const prototypeOf = Object.getPrototypeOf;
const nativeShift = Array.prototype.shift;
const nativeSplice = Array.prototype.splice;
const owns = Object.hasOwn;
const sameValue = Object.is;
const shiftArray = uncurry(nativeShift);
const nativeMethods = new Map([
    [Date.prototype, Object.getOwnPropertyDescriptors(Date.prototype)],
    [
        ArrayBuffer.prototype,
        Object.getOwnPropertyDescriptors(ArrayBuffer.prototype),
    ],
    [DataView.prototype, Object.getOwnPropertyDescriptors(DataView.prototype)],
    [nativeTyped, Object.getOwnPropertyDescriptors(nativeTyped)],
] as [object, Record<PropertyKey, PropertyDescriptor>][]);
const mapGet = uncurry(Map.prototype.get);
const mapSet: CollectionOperation = uncurry(Map.prototype.set);
const mapDelete: CollectionOperation = uncurry(Map.prototype.delete);
const setAdd: CollectionOperation = uncurry(Set.prototype.add);
const setDelete: CollectionOperation = uncurry(Set.prototype.delete);
const mapHas = uncurry(Map.prototype.has);
const setHas = uncurry(Set.prototype.has);
type ByteBacking = { buffer: ArrayBuffer; view: any };
const byteCache = new WeakMap<OwnedNode, ByteBacking>();
const typedWrites = new Set(["copyWithin", "fill", "reverse", "set", "sort"]);

function byteBacking(node: OwnedNode, buffer: ArrayBuffer): ByteBacking {
    let cached = byteCache.get(node);
    if (cached?.buffer === buffer) return cached;
    const { construct, offset, length } = node.bytes!;
    const view = new construct(buffer, offset, length);
    if (cached) {
        cached.buffer = buffer;
        cached.view = view;
    } else {
        cached = { buffer, view };
        byteCache.set(node, cached);
    }
    return cached;
}

// These scalar reads cannot retain the private backing across a publication.
export function readByteField(node: OwnedNode, key: string | symbol): unknown {
    const bytes = node.bytes!;
    if (key === "byteOffset") return bytes.offset;
    if (key === "length")
        return node.kind === "typed" ? bytes.length : undefined;
    if (node.kind === "data")
        return key === "byteLength" ? bytes.length : undefined;
    const view = byteBacking(node, bytes.buffer.data).view;
    if (key === "byteLength")
        return applyFunction(getTypedByteLength, view, []);
    return owns(view, key) ? view[key] : undefined;
}

export function ownedBacking(node: OwnedNode, scope?: WriteScope): any {
    const bytes = node.bytes;
    if (!bytes) {
        if (scope) return scope.backing(node);
        // General native operations may retain this backing across a publication.
        // The specialized index reader only returns a primitive.
        if (node.kind === "buffer") observeBuffer(node.data);
        return node.data;
    }
    return byteBacking(node, ownedBacking(bytes.buffer, scope)).view;
}

type CollectionOperation = (
    target: any,
    key: unknown,
    value: unknown,
) => unknown;
type Traversals = { count: number };
const iteratedCollections = new WeakMap<object, Traversals>();

function retainCollection(data: object) {
    let traversals = iteratedCollections.get(data);
    if (!traversals) iteratedCollections.set(data, (traversals = { count: 0 }));
    traversals.count++;
    return traversals;
}

class OwnedCollectionEdit {
    declare next?: OwnedCollectionEdit;
    constructor(
        readonly node: OwnedNode,
        private readonly method: CollectionOperation,
        private readonly key: unknown,
        private readonly value: unknown,
    ) {}

    grows() {
        return (
            this.method === setAdd ||
            (this.method === mapSet && !mapHas(this.node.data, this.key))
        );
    }

    canApplyInPlace() {
        return (
            !this.node.live || !iteratedCollections.get(this.node.data)?.count
        );
    }

    apply(target: Map<unknown, unknown> | Set<unknown>) {
        this.method(target, this.key, this.value);
        if (target === this.node.data)
            recordCollectionEdit(
                target,
                this.key,
                this.value,
                this.method === mapDelete || this.method === setDelete,
            );
    }
}
Object.setPrototypeOf(OwnedCollectionEdit.prototype, null);

export class WriteScope {
    declare private active: boolean;
    declare private importing: boolean;
    declare private staged: Map<OwnedNode, any> | undefined;
    get changes() {
        return (this.staged ??= new Map<OwnedNode, any>());
    }

    // True proves a difference. A location also enables precise scalar delivery.
    declare knownChange:
        | true
        | { node: OwnedNode; key: string | symbol }
        | undefined;

    declare private removed: { node: OwnedNode; key: PropertyKey } | undefined;

    declare pendingEdit:
        | OwnedFieldEdit
        | OwnedRecordEdits
        | OwnedByteEdit
        | OwnedDataViewEdit
        | OwnedArrayAppend
        | OwnedCollectionEdit
        | undefined;

    // The null-prototype scope allocates these only on mixed transactions.
    declare private collections?: true;
    declare private firstEdit?: OwnedCollectionEdit;
    declare private insertion?: OwnedCollectionEdit;

    private copyCollection(edit: OwnedCollectionEdit) {
        const copy = cloneBacking(edit.node);
        edit.apply(copy);
        this.changes.set(edit.node, copy);
        return copy;
    }

    prepareCollections() {
        if (!this.collections) return;
        for (const [node, edit] of this.changes) {
            if (!(edit instanceof OwnedCollectionEdit)) continue;
            const grows = edit.grows();
            if (!edit.canApplyInPlace() || (grows && this.insertion)) {
                this.copyCollection(edit);
                continue;
            }
            // Only scalar edges change. Paths and observers can inspect the
            // original graph until the whole transaction has been validated.
            this.changes.set(node, node.data);
            if (grows) this.insertion = edit;
            else {
                edit.next = this.firstEdit;
                this.firstEdit = edit;
            }
        }
    }

    commitCollections() {
        // Capacity failure must precede any deletion or replacement.
        this.insertion?.apply(this.insertion.node.data);
        for (let edit = this.firstEdit; edit; edit = edit.next)
            edit.apply(edit.node.data);
    }

    backing(node: OwnedNode, untouchedKey?: PropertyKey): any {
        const edits = this.pendingEdit;
        if (
            edits?.node === node &&
            (untouchedKey === undefined ||
                ((edits instanceof OwnedFieldEdit ||
                    edits instanceof OwnedRecordEdits) &&
                    edits.touches(untouchedKey)))
        )
            this.materialize();
        const value = this.staged?.get(node);
        return this.collections && value instanceof OwnedCollectionEdit
            ? this.copyCollection(value)
            : (value ?? node.data);
    }

    materialize(nextWrite?: OwnedNode) {
        const edits = this.pendingEdit;
        if (!edits) return;
        if (
            nextWrite &&
            nextWrite !== edits.node &&
            edits instanceof OwnedCollectionEdit
        ) {
            this.collections = true;
            this.changes.set(edits.node, edits);
            this.pendingEdit = undefined;
            return;
        }
        const copy = cloneBacking(edits.node);
        edits.apply(copy);
        this.changes.set(edits.node, copy);
        // A field edit keeps the location the ordinary scalar write records.
        this.knownChange =
            edits instanceof OwnedFieldEdit && this.trackScalar === "locate"
                ? edits
                : true;
        this.pendingEdit = undefined;
    }

    // The only write so far replaces a scalar slot with a scalar: keep it
    // pending instead of copying the backing.
    deferField(
        node: OwnedNode,
        key: string | symbol,
        before: unknown,
        after: unknown,
    ) {
        if (
            this.pendingEdit ||
            this.staged?.size ||
            before instanceof OwnedNode ||
            after instanceof OwnedNode
        )
            return false;
        this.pendingEdit = new OwnedFieldEdit(node, key, after);
        return true;
    }

    structuralEdit(node: OwnedNode) {
        if (this.importing)
            throw new TypeError("Cannot write while importing owned data");
        if (
            this.staged?.size ||
            (this.pendingEdit && this.pendingEdit.node !== node)
        )
            return;
        const pending = this.pendingEdit;
        if (pending)
            return pending instanceof OwnedRecordEdits ? pending : undefined;
        return (this.pendingEdit = new OwnedRecordEdits(node));
    }

    recordDeletion(node: OwnedNode, key: PropertyKey) {
        this.removed = { node, key };
    }

    stillMissing(node: OwnedNode, staged: object) {
        const removed = this.removed;
        return (
            removed?.node === node &&
            owns(node.data, removed.key) &&
            !owns(staged, removed.key)
        );
    }

    declare private readonly trackScalar: "compare" | "locate" | undefined;
    // Non-root drafts this update has issued, linked through
    // `DraftView.nextIssued`. Only one update of a store is active at a time,
    // so one link suffices.
    declare private issued: DraftView | undefined;

    // The prototype is null: plain assignments cannot reach a setter.
    constructor(trackScalar?: "compare" | "locate") {
        this.trackScalar = trackScalar;
        this.active = true;
        this.importing = false;
        this.staged = undefined;
        this.knownChange = undefined;
        this.removed = undefined;
        this.pendingEdit = undefined;
        this.issued = undefined;
    }

    assertActive() {
        if (!this.active) throw new TypeError("The update draft has expired");
    }

    acquire(node: OwnedNode, input: unknown) {
        this.assertActive();
        if (this.importing)
            throw new TypeError("Cannot write while importing owned data");
        if (
            input === null ||
            (typeof input !== "object" && typeof input !== "function")
        )
            return input;
        this.importing = true;
        try {
            return node.graph.acquire(input, this);
        } finally {
            this.importing = false;
        }
    }

    setMapEntry(
        node: OwnedNode,
        data: Map<unknown, unknown>,
        key: unknown,
        value: unknown,
    ) {
        const previous = mapGet(data, key);
        const exists = previous !== undefined || mapHas(data, key);
        if (exists && sameValue(previous, value)) return;
        this.changeCollection(
            node,
            mapSet,
            key,
            value,
            (exists || !(key instanceof OwnedNode)) &&
                !(previous instanceof OwnedNode) &&
                !(value instanceof OwnedNode),
        );
    }

    addSetEntry(node: OwnedNode, data: Set<unknown>, value: unknown) {
        if (!setHas(data, value))
            this.changeCollection(
                node,
                setAdd,
                value,
                undefined,
                !(value instanceof OwnedNode),
            );
    }

    deleteEntry(node: OwnedNode, key: unknown) {
        const data = this.backing(node);
        const map = node.kind === "map";
        if (!(map ? mapHas(data, key) : setHas(data, key))) return false;
        this.changeCollection(
            node,
            map ? mapDelete : setDelete,
            key,
            undefined,
            !(key instanceof OwnedNode) &&
                (!map || !(mapGet(data, key) instanceof OwnedNode)),
        );
        return true;
    }

    private changeCollection(
        node: OwnedNode,
        method: CollectionOperation,
        key: unknown,
        value: unknown,
        scalarEdges: boolean,
    ) {
        if (scalarEdges && !this.importing && !this.staged?.has(node)) {
            const edit = new OwnedCollectionEdit(node, method, key, value);
            if (!this.pendingEdit && !this.staged?.size) {
                this.pendingEdit = edit;
                return;
            }
            if (this.pendingEdit) this.materialize(node);
            this.knownChange = undefined;
            this.collections = true;
            this.changes.set(node, edit);
        } else method(this.writable(node), key, value);
    }

    writeDataField(node: OwnedNode, setter: DataSetter, args: unknown[]) {
        this.assertActive();
        const index = args.length > 0 ? args[0] : undefined;
        const value = args.length > 1 ? args[1] : undefined;
        const littleEndian = args.length > 2 ? args[2] : undefined;
        if (
            !this.importing &&
            !this.pendingEdit &&
            !this.staged?.size &&
            typeof index === "number" &&
            Number.isSafeInteger(index) &&
            index >= 0 &&
            index + setter.width <= node.bytes!.length &&
            (typeof value === "number" || typeof value === "bigint") &&
            (littleEndian === undefined || typeof littleEndian === "boolean")
        ) {
            const edit = new OwnedDataViewEdit(
                node,
                setter,
                index,
                value,
                littleEndian,
            );
            if (edit.changed) this.pendingEdit = edit;
            return;
        }
        applyFunction(setter.method, this.writable(node), args);
    }

    writeTypedIndex(
        node: OwnedNode,
        native: ArrayBufferView,
        key: string,
        before: unknown,
        value: unknown,
    ) {
        if (this.importing)
            throw new TypeError("Cannot write while importing owned data");
        if (
            !this.pendingEdit &&
            !this.staged?.size &&
            (typeof value === "number" || typeof value === "bigint")
        ) {
            const edit = new OwnedByteEdit(node, native, +key, before, value);
            if (edit.changed) this.pendingEdit = edit;
        } else {
            this.writable(node)[key] = value;
        }
        return true;
    }

    writable(
        node: OwnedNode,
        existing?: string | symbol,
        before?: unknown,
        after?: unknown,
    ) {
        this.assertActive();
        if (this.importing)
            throw new TypeError("Cannot write while importing owned data");
        if (this.pendingEdit) this.materialize(node);
        if (this.trackScalar) {
            this.knownChange =
                existing !== undefined &&
                !this.staged?.size &&
                !(before instanceof OwnedNode) &&
                !(after instanceof OwnedNode)
                    ? this.trackScalar === "locate"
                        ? { node, key: existing }
                        : true
                    : undefined;
        }
        if (node.bytes) {
            this.writable(node.bytes.buffer);
            return ownedBacking(node, this);
        }
        let staged = this.staged?.get(node);
        if (this.collections && staged instanceof OwnedCollectionEdit)
            return this.copyCollection(staged);
        if (staged === undefined) {
            staged = cloneBacking(node);
            this.changes.set(node, staged);
        }
        return staged;
    }

    // Issuing the node's persistent draft makes this update its only valid
    // user. The draft reaches its node only until `close`.
    view(node: OwnedNode) {
        let draft = node.draft as DraftView | undefined;
        if (draft === undefined) draft = createDraft(node, this);
        else if (draft.scope === this) return draft.view;
        else {
            draft.scope = this;
            draft.node = node;
        }
        draft.nextIssued = this.issued;
        this.issued = draft;
        return draft.view;
    }

    // The update opens with the root draft. The root stays bound to it, which
    // spares the list in every update: a root leaves the state only through
    // `set`, which unbinds it (`expireRootDraft`).
    viewRoot(root: OwnedNode) {
        const draft =
            (root.draft as DraftView | undefined) ?? createDraft(root, this);
        draft.scope = this;
        draft.node = root;
        return draft.view;
    }

    // Drafts keep the scope that issued them last, so it drops staged changes.
    // An expired draft the application holds must not keep its node, which
    // may leave the state, alive: unbind every listed draft.
    close() {
        this.active = false;
        for (let draft = this.issued; draft !== undefined;) {
            const next = draft.nextIssued;
            draft.node = expiredDraftNode;
            draft.nextIssued = undefined;
            draft = next;
        }
        this.issued = undefined;
        this.staged?.clear();
        if (this.collections) this.firstEdit = this.insertion = undefined;
        this.knownChange = undefined;
        this.removed = undefined;
        this.pendingEdit = undefined;
    }
}

Object.setPrototypeOf(WriteScope.prototype, null);

function shell(node: OwnedNode) {
    if (node.kind !== "array") return Object.create(node.prototype);
    const target: unknown[] = [];
    if (node.prototype === null) Object.setPrototypeOf(target, null);
    return target;
}

export function viewValue(value: any, scope?: WriteScope): any {
    if (!(value instanceof OwnedNode)) return value;
    if (scope) return scope.view(value);
    return value.live ?? createLiveView(value);
}

type SnapshotScan = { current?: WeakRef<CommittedTypedView> };
const SnapshotReference = globalThis.WeakRef;
const readSnapshotReference =
    SnapshotReference && uncurry(SnapshotReference.prototype.deref);
const snapshotScans = new WeakMap<OwnedGraph, SnapshotScan>();

export function createSnapshotTypedView(node: OwnedNode, source: OwnedNode) {
    const { length } = node.bytes!;
    if (
        !SnapshotReference ||
        !forwardLiveIndices ||
        length < 2 * confirmScan ||
        length > maxIndexedSlots
    )
        return;
    let scan = snapshotScans.get(source.graph);
    if (!scan) {
        scan = { current: undefined };
        snapshotScans.set(source.graph, scan);
    }
    createLiveView(node, scan);
}

function createLiveView(node: OwnedNode, scan?: SnapshotScan) {
    // A user can hold this view, and through it the node, after its parent goes.
    weakenOwner(node);
    const target = shell(node);
    let handler: OwnedView;
    if (node.kind === "typed") handler = new CommittedTypedView(node, scan);
    else if (node.kind === "data") handler = new CommittedDataView(node);
    else if (
        node.kind === "array" &&
        (node.data.length === 0 ||
            (owns(node.data, "0") && node.data[0] instanceof OwnedNode))
    ) {
        handler = new CommittedArrayView(node, target);
    } else handler = new OwnedView(node);
    const view = new Proxy(target, handler);
    registerOwnedView(view, node);
    return (node.live = view);
}

function requireWrite(scope: WriteScope | undefined): WriteScope {
    if (!scope)
        throw new TypeError("State is read-only. Use the update draft.");
    scope.assertActive();
    return scope;
}

function lookupKey(key: unknown, node: OwnedNode, scope?: WriteScope): any {
    const handle = recognizeHandle(key);
    if (handle?.scope && handle.scope !== scope)
        throw new TypeError("Invalid draft key");
    // Historical leaf keys are stored as their frozen records.
    return handle?.node?.graph === node.graph && !handle.scalarRecord
        ? handle.node
        : key;
}

function* collectionIterator(
    raw: Iterable<any>,
    scope: WriteScope | undefined,
    pair: boolean,
    traversals?: Traversals,
) {
    try {
        scope?.assertActive();
        for (const value of raw) {
            scope?.assertActive();
            yield pair
                ? [viewValue(value[0], scope), viewValue(value[1], scope)]
                : viewValue(value, scope);
            scope?.assertActive();
        }
    } finally {
        if (traversals) traversals.count--;
    }
}

// Object arguments can run coercion or require acquisition during the edit.
function canSplicePrivately(args: readonly unknown[]) {
    for (let i = 0; i < args.length; i++) {
        const value = args[i];
        if (i < 2) {
            if (value !== undefined && typeof value !== "number") return false;
        } else if (
            value !== null &&
            (typeof value === "object" || typeof value === "function")
        ) {
            return false;
        }
    }
    return true;
}

const unhandledKey = Symbol();

// The draft's own shift and splice keep the backing private (rare in updates).
function draftArrayMethod(
    node: OwnedNode,
    scope: WriteScope,
    key: "shift" | "splice",
    receiver: any,
) {
    if (key === "shift")
        return function (this: unknown) {
            scope.assertActive();
            if (this !== receiver) return shiftArray(this);
            // Read inherited slots through the draft so foreign values are acquired.
            const dense = isDenseOwnedArray(ownedBacking(node, scope));
            if (!dense && !hasUnindexedPrototype(node.prototype))
                return shiftArray(this);
            const writable = scope.writable(node);
            const shifted = shiftArray(writable);
            if (!dense) shiftOwnedArrayGap(writable);
            return viewValue(shifted, scope);
        };
    return function (this: unknown, ...args: unknown[]) {
        scope.assertActive();
        if (this === receiver && canSplicePrivately(args)) {
            const backing = scope.backing(node);
            if (
                backing.length + args.length <= 0xffffffff &&
                isDenseOwnedArray(backing) &&
                hasNativeArraySpecies(node.prototype) &&
                // Without inserted items a dense backing only reads, writes and
                // deletes its own slots, so inherited indices are unobservable;
                // an insertion can write past its length.
                (args.length <= 2 || hasUnindexedPrototype(node.prototype))
            ) {
                // No species constructor, coercion or inherited index can see private rows.
                const removed = applyFunction(
                    nativeSplice,
                    scope.writable(node),
                    args,
                );
                for (let i = 0; i < removed.length; i++)
                    removed[i] = viewValue(removed[i], scope);
                return removed;
            }
        }
        return applyFunction(nativeSplice, this, args);
    };
}

// A draft handler's scope belongs to the update that issued the draft last;
// every trap rejects it once that update has closed. Live views have none.
class OwnedView implements ProxyHandler<object> {
    constructor(
        readonly node: OwnedNode,
        public scope?: WriteScope,
    ) {}

    get(_target: object, key: PropertyKey, receiver: any) {
        const { node, scope } = this;
        scope?.assertActive();
        const data = ownedBacking(node, scope);
        switch (node.kind) {
            case "array": {
                const value = Reflect.get(data, key, receiver);
                if (
                    scope &&
                    ((key === "shift" && value === nativeShift) ||
                        (key === "splice" && value === nativeSplice)) &&
                    receiver === scope.view(node)
                )
                    return draftArrayMethod(node, scope, key, receiver);
                return viewValue(value, scope);
            }
            case "record":
                return viewValue(Reflect.get(data, key, receiver), scope);
            case "map":
            case "set":
                return this.collection(key, receiver);
            case "date":
            case "buffer":
            case "data": {
                const result = this.nativeKind(data, key, receiver);
                if (result !== unhandledKey) return result;
                break;
            }
            case "typed":
                return this.typed(data, key, receiver);
        }
        return Reflect.get(node.prototype!, key, receiver);
    }

    // Date, ArrayBuffer and DataView reads, kept out of the common trap.
    private nativeKind(data: any, key: PropertyKey, receiver: any): unknown {
        const { node, scope } = this;
        switch (node.kind) {
            case "date":
                return this.nativeMethod(
                    Date.prototype,
                    key,
                    typeof key === "string" && key.startsWith("set"),
                    receiver,
                );
            case "buffer":
                if (
                    key === "byteLength" ||
                    key === "maxByteLength" ||
                    key === "resizable"
                )
                    return Reflect.get(data, key, data);
                if (key === "slice")
                    return this.nativeMethod(
                        ArrayBuffer.prototype,
                        key,
                        false,
                        receiver,
                    );
                return unhandledKey;
            case "data":
                if (key === "buffer")
                    return viewValue(node.bytes!.buffer, scope);
                if (key === "byteLength" || key === "byteOffset")
                    return data[key];
                if (scope && typeof key === "string") {
                    const setter = dataViewSetter(key);
                    if (setter)
                        return (...args: unknown[]) =>
                            scope.writeDataField(node, setter, args);
                }
                if (
                    typeof key === "string" &&
                    (key.startsWith("get") || key.startsWith("set"))
                )
                    return this.nativeMethod(
                        DataView.prototype,
                        key,
                        key.startsWith("set"),
                        receiver,
                    );
                return unhandledKey;
        }
        return unhandledKey;
    }

    private nativeMethod(
        prototype: object,
        key: PropertyKey,
        writes: boolean,
        receiver: any,
    ) {
        const { node, scope } = this;
        const descriptor = nativeMethods.get(prototype);
        const method =
            descriptor && Object.hasOwn(descriptor, key)
                ? descriptor[key].value
                : undefined;
        if (typeof method !== "function" || key === "constructor")
            return Reflect.get(prototype, key, receiver);
        return (...args: any[]) => {
            scope?.assertActive();
            const data = writes
                ? requireWrite(scope).writable(node)
                : ownedBacking(node, scope);
            const result = applyFunction(method, data, args);
            return result === data ? receiver : result;
        };
    }

    private collection(key: PropertyKey, receiver: any) {
        const { node, scope } = this;
        const map = node.kind === "map";
        const proto = map ? Map.prototype : Set.prototype;
        if (key === "size") return ownedBacking(node, scope).size;
        if (key === "has" || (map && key === "get")) {
            if (!scope) {
                if (key === "get")
                    return (value: unknown) =>
                        viewValue(mapGet(node.data, lookupKey(value, node)));
                return map
                    ? (value: unknown) =>
                          mapHas(node.data, lookupKey(value, node))
                    : (value: unknown) =>
                          setHas(node.data, lookupKey(value, node));
            }
            return (value: unknown) => {
                scope.assertActive();
                return viewValue(
                    ownedBacking(node, scope)[key](
                        lookupKey(value, node, scope),
                    ),
                    scope,
                );
            };
        }
        if ((map && key === "set") || (!map && key === "add"))
            return (first: unknown, second: unknown) => {
                const frame = requireWrite(scope);
                const data = ownedBacking(node, scope);
                if (map) {
                    let k: unknown;
                    let v: unknown;
                    if (first === null || typeof first !== "object") {
                        k = frame.acquire(node, first);
                        v = frame.acquire(node, second);
                    } else {
                        // One ownership traversal preserves references shared by key and value.
                        const pair = frame.acquire(node, [first, second]).data;
                        k = pair[0];
                        v = pair[1];
                    }
                    frame.setMapEntry(node, data, k, v);
                } else {
                    const v = frame.acquire(node, first);
                    frame.addSetEntry(node, data, v);
                }
                return receiver;
            };
        if (key === "clear")
            return () => {
                const frame = requireWrite(scope);
                if (ownedBacking(node, scope).size)
                    frame.writable(node).clear();
            };
        if (key === "delete")
            return (value: unknown) => {
                const frame = requireWrite(scope);
                const k = lookupKey(value, node, scope);
                return frame.deleteEntry(node, k);
            };
        if (
            key === "entries" ||
            key === "keys" ||
            key === "values" ||
            key === Symbol.iterator
        )
            return () => {
                scope?.assertActive();
                const method =
                    key === Symbol.iterator
                        ? map
                            ? "entries"
                            : "values"
                        : key;
                const data = scope ? scope.writable(node) : node.data;
                return collectionIterator(
                    data[method](),
                    scope,
                    method === "entries",
                    scope ? undefined : retainCollection(data),
                );
            };
        if (key === "forEach")
            return (callback: any, context: unknown) => {
                scope?.assertActive();
                if (typeof callback !== "function")
                    throw new TypeError("Expected a collection callback");
                const data = scope ? scope.writable(node) : node.data;
                const traversals = scope ? undefined : retainCollection(data);
                try {
                    data.forEach((v: any, k: any) => {
                        scope?.assertActive();
                        callFunction(
                            callback,
                            context,
                            viewValue(v, scope),
                            viewValue(k, scope),
                            receiver,
                        );
                    });
                } finally {
                    if (traversals) traversals.count--;
                }
            };
        return Reflect.get(proto, key, receiver);
    }

    private typed(data: any, key: PropertyKey, receiver: any) {
        const { node, scope } = this;
        if (key === "buffer") return viewValue(node.bytes!.buffer, scope);
        if (
            key === "length" ||
            key === "byteLength" ||
            key === "byteOffset" ||
            key === "BYTES_PER_ELEMENT" ||
            key === Symbol.toStringTag ||
            Object.hasOwn(data, key)
        )
            return data[key];
        const descriptors = nativeMethods.get(nativeTyped)!;
        const method = Object.hasOwn(descriptors, key)
            ? descriptors[key].value
            : undefined;
        if (typeof method !== "function" || key === "constructor")
            return Reflect.get(node.prototype!, key, receiver);
        if (
            key === "entries" ||
            key === "keys" ||
            key === "values" ||
            key === Symbol.iterator
        )
            return () => {
                scope?.assertActive();
                return collectionIterator(
                    callFunction(
                        method,
                        scope ? scope.writable(node) : ownedBacking(node),
                    ) as Iterable<unknown>,
                    scope,
                    false,
                );
            };
        const visit = typedCallbacks.get(method);
        if (visit)
            return (callback: any, ...args: any[]) => {
                scope?.assertActive();
                const raw = scope ? scope.writable(node) : ownedBacking(node);
                if (visit !== "map" && visit !== "filter")
                    return visitTypedArray(raw, receiver, visit, [
                        callback,
                        ...args,
                    ]);
                if (typeof callback !== "function")
                    throw new TypeError("Expected a typed array callback");
                return callFunction(method, raw, (value: any, index: number) =>
                    callFunction(callback, args[0], value, index, receiver),
                );
            };
        if (key === "subarray")
            return (...args: any[]) => {
                scope?.assertActive();
                const result = applyFunction(
                    method,
                    ownedBacking(node, scope),
                    args,
                ) as any;
                const bytes = {
                    ...node.bytes!,
                    length: result.length,
                    offset: result.byteOffset,
                };
                return viewValue(
                    new OwnedNode(
                        node.graph,
                        "typed",
                        node.prototype,
                        undefined,
                        bytes,
                    ),
                    scope,
                );
            };
        return (...args: any[]) => {
            scope?.assertActive();
            const raw =
                typeof key === "string" && typedWrites.has(key)
                    ? requireWrite(scope).writable(node)
                    : ownedBacking(node, scope);
            if (key === "set") {
                const handle = recognizeHandle(args[0]);
                if (handle?.scope && handle.scope !== scope)
                    throw new TypeError("Invalid draft source");
                if (handle?.node?.kind === "typed")
                    args[0] = ownedBacking(
                        handle.node,
                        handle.node.graph === node.graph ? scope : undefined,
                    );
            }
            const result = applyFunction(method, raw, args);
            return result === raw ? receiver : result;
        };
    }

    set(_target: object, key: string | symbol, value: unknown) {
        const { node, scope } = this;
        const frame = requireWrite(scope);
        // Native push finishes by assigning the length implied by its last index.
        const pending = frame.pendingEdit;
        if (
            key === "length" &&
            pending instanceof OwnedArrayAppend &&
            pending.node === node &&
            value === pending.index + 1
        )
            return true;
        const data =
            node.kind === "record"
                ? frame.backing(node, key)
                : ownedBacking(node, scope);
        if (node.kind === "typed") {
            if (typeof key !== "string" || !owns(data, key))
                throw new RangeError("Invalid typed array index");
            const before = data[key];
            if (sameValue(before, value)) return true;
            return frame.writeTypedIndex(node, data, key, before, value);
        }
        if (node.kind !== "record" && node.kind !== "array")
            throw new TypeError("Use the collection's methods inside update");
        const current = Object.getOwnPropertyDescriptor(data, key);
        if (node.kind === "array" && key === "length") {
            if (typeof value !== "number" || value >>> 0 !== value)
                throw new RangeError("Invalid array length");
            if (data.length !== value)
                resizeOwnedArray(frame.writable(node), value);
            return true;
        }
        const next = frame.acquire(node, value);
        if (current && Object.is(current.value, next)) return true;
        if (
            node.kind === "array" &&
            key === `${data.length}` &&
            data.length < 0xffffffff &&
            !frame.pendingEdit &&
            !frame.changes.size
        ) {
            frame.pendingEdit = new OwnedArrayAppend(node, data.length, next);
            return true;
        }
        if (!current && node.kind === "record") {
            const edits = frame.structuralEdit(node);
            if (edits) {
                edits.add(key, next);
                return true;
            }
        }
        if (current && frame.deferField(node, key, current.value, next))
            return true;
        const draft = frame.writable(
            node,
            current ? key : undefined,
            current?.value,
            next,
        );
        if (current) draft[key] = next;
        else {
            const length = node.kind === "array" ? draft.length : undefined;
            defineOwnedData(draft, key, next);
            // Only an adjacent append extends the array by exactly one slot.
            if (length !== undefined && draft.length !== length + 1)
                invalidateDenseOwnedArray(draft);
        }
        return true;
    }

    deleteProperty(_target: object, key: PropertyKey) {
        const { node, scope } = this;
        const frame = requireWrite(scope);
        if (node.kind !== "record" && node.kind !== "array") return false;
        const data =
            node.kind === "record"
                ? frame.backing(node, key)
                : ownedBacking(node, scope);
        if (!Object.hasOwn(data, key)) return true;
        if (node.kind === "array" && key === "length") return false;
        if (node.kind === "record") {
            const edits = frame.structuralEdit(node);
            if (edits) {
                edits.remove(key);
                return true;
            }
        }
        const draft = frame.writable(node);
        const deleted = Reflect.deleteProperty(draft, key);
        if (deleted) {
            if (node.kind === "array") rememberOwnedArrayDeletion(draft, key);
            else frame.recordDeletion(node, key);
        }
        return deleted;
    }

    has(_target: object, key: PropertyKey) {
        this.scope?.assertActive();
        return Reflect.has(ownedBacking(this.node, this.scope), key);
    }
    ownKeys() {
        this.scope?.assertActive();
        return Reflect.ownKeys(ownedBacking(this.node, this.scope));
    }
    getOwnPropertyDescriptor(_target: object, key: PropertyKey) {
        this.scope?.assertActive();
        const field = Object.getOwnPropertyDescriptor(
            ownedBacking(this.node, this.scope),
            key,
        );
        if (field) {
            field.value = viewValue(field.value, this.scope);
            if (this.node.kind === "record") {
                // The live proxy has a separate extensible target, even if a
                // historical snapshot has frozen the committed scalar backing.
                field.configurable = true;
                field.writable = true;
            }
        }
        return field;
    }
    defineProperty() {
        this.scope?.assertActive();
        return false;
    }
    setPrototypeOf() {
        this.scope?.assertActive();
        return false;
    }
    preventExtensions() {
        this.scope?.assertActive();
        return false;
    }
}
Object.setPrototypeOf(OwnedView.prototype, null);

// The node of every expired draft. Its own graph and missing backing reject
// any use that would bypass the scope check.
const expiredDraftNode = new OwnedNode(
    new OwnedGraph(),
    "record",
    null,
    undefined,
);

// The persistent draft of one node: proxy handler and registered handle.
// A non-root draft reaches the node only while the update that issued it is
// active; a root draft, while its node is the root.
class DraftView extends OwnedView implements DraftHandle {
    declare node: OwnedNode;
    declare readonly view: object;
    declare scope: WriteScope;
    declare nextIssued: DraftView | undefined;

    // OwnedView.prototype is null: plain assignments cannot reach a setter.
    constructor(node: OwnedNode, scope: WriteScope) {
        super(node, scope);
        this.view = new Proxy(shell(node), this);
        this.nextIssued = undefined;
    }

    // The remaining traps reach the target; an expired draft rejects them too.
    getPrototypeOf(target: object) {
        this.scope.assertActive();
        return Reflect.getPrototypeOf(target);
    }
    isExtensible(target: object) {
        this.scope.assertActive();
        return Reflect.isExtensible(target);
    }
}

// A root replaced by `set` may be detached: its draft must not hold it.
export function expireRootDraft(root: OwnedNode) {
    const draft = root.draft as DraftView | undefined;
    if (draft !== undefined) draft.node = expiredDraftNode;
}

function createDraft(node: OwnedNode, scope: WriteScope) {
    // A user can hold the draft, and through it the node, after its parent goes.
    weakenOwner(node);
    const draft = new DraftView(node, scope);
    registerDraftView(draft);
    node.draft = draft;
    return draft;
}

// Only primitive collection snapshots use this handler. Native iteration,
// graph import and reflection all resolve the same historical container.
class HistoricalCollectionView extends OwnedView {
    constructor(
        node: OwnedNode,
        private readonly version: CollectionVersion,
    ) {
        super(node);
    }

    override get(target: object, key: PropertyKey, receiver: unknown) {
        if (key === "size") return this.version.size;
        if (key === "has" || (key === "get" && this.node.kind === "map"))
            return (value: unknown) =>
                this.version.read(lookupKey(value, this.node), key === "has");
        return super.get(target, key, receiver);
    }
}

export function attachCollectionVersion(
    node: OwnedNode,
    version: CollectionVersion,
) {
    defineOwnProperty(node, "data", {
        __proto__: null,
        get: () => version.materialize(),
    } as PropertyDescriptor);
    const view = new Proxy(
        shell(node),
        new HistoricalCollectionView(node, version),
    );
    registerOwnedView(view, node);
    node.live = view;
}

// A stable array can forward reads through ordinary own slots. Its target
// contains only public values; write and reflection traps stay installed.
const arrayReaders = new WeakMap<OwnedNode, CommittedArrayView>();

export function resetArrayReader(node: OwnedNode) {
    if (node.kind === "array") arrayReaders.get(node)?.reset();
}

class CommittedDataView extends OwnedView {
    get(target: object, key: PropertyKey, receiver: unknown): any {
        const { node } = this;
        const layout = node.bytes!;
        if (key === "byteOffset") return layout.offset;
        if (key === "byteLength") return layout.length;
        if (key === "buffer") return viewValue(layout.buffer);
        const method = typeof key === "string" && dataViewReader(key);
        if (!method) return super.get(target, key, receiver);
        return (...args: unknown[]) => {
            const buffer = layout.buffer.data;
            const native = byteBacking(node, buffer).view;
            const offset = args.length ? args[0] : undefined;
            // Native conversion can publish a new generation during the read.
            if (
                offset !== null &&
                (typeof offset === "object" || typeof offset === "function")
            )
                return withObservedBuffer(buffer, () =>
                    applyFunction(method, native, args),
                );
            return applyFunction(method, native, args);
        };
    }
}

class CommittedArrayView extends OwnedView {
    declare private sawStart: boolean;
    declare private next: number;
    declare private readonly target: unknown[];

    // OwnedView.prototype is null: plain assignments cannot reach a setter.
    constructor(node: OwnedNode, target: unknown[]) {
        super(node);
        this.sawStart = false;
        this.next = 0;
        this.target = target;
        arrayReaders.set(node, this);
    }

    get(_target: object, key: PropertyKey, receiver: unknown): any {
        const data = this.node.data;
        if (key === "0" && data.length > 1) {
            if (this.next === data.length) this.forward(data);
            else if (this.sawStart) this.next = 1;
            this.sawStart = true;
        } else if (this.next && key !== "length" && key === String(this.next)) {
            this.next++;
        }
        return viewValue(Reflect.get(data, key, receiver));
    }

    private forward(data: readonly unknown[]) {
        // Retry an ineligible shape only after its next edit.
        this.get = OwnedView.prototype.get;
        if (!isDenseOwnedArray(data)) return;
        const target = this.target;
        setIndexPrototype(target, null);
        for (let i = 0; i < data.length; i++) {
            const value = data[i];
            // Address writes can change scalar slots in place. Only arrays
            // consisting entirely of live objects may forward their indices.
            if (!(value instanceof OwnedNode) || !value.live) {
                target.length = 0;
                setIndexPrototype(target, this.node.prototype);
                return;
            }
            target[i] = value.live;
        }
        setIndexPrototype(target, this.node.prototype);
        defineOwnProperty(this, "get", {
            __proto__: null,
            value: undefined,
            writable: true,
        } as PropertyDescriptor);
    }

    reset() {
        this.sawStart = false;
        this.next = 0;
        if (this.get !== CommittedArrayView.prototype.get) {
            this.target.length = 0;
            this.get = CommittedArrayView.prototype.get;
        }
    }
}

function sliceCommitted(node: OwnedNode, start?: unknown, end?: unknown) {
    const { buffer, construct } = node.bytes!;
    const backing = buffer.data;
    const raw = byteBacking(node, backing).view;
    const ctor = descriptor(node.prototype!, "constructor");
    // A custom constructor accessor receives the private view as its receiver.
    // Keep its backing observed even after the accessor returns.
    if (
        owns(raw, "constructor") ||
        prototypeOf(raw) !== node.prototype ||
        !ctor ||
        !owns(ctor, "value") ||
        ctor.value !== construct
    )
        observeBuffer(backing);
    return withObservedBuffer(backing, () =>
        applyFunction(typedSlice, raw, [start, end]),
    );
}

// A replaced backing keeps the ordinary live reader thereafter.
const forwardLiveIndices =
    typeof process === "object" &&
    process?.release?.name === "node" &&
    process.versions?.node?.startsWith("24.") &&
    process.versions?.v8?.startsWith("13.6.");
const setIndexPrototype = Object.setPrototypeOf;
const allocateIndexTarget = Object.create;
const IndexArray = Array;
const indexedType = Float64Array;
const defineOwnProperty = Object.defineProperty;
const getTypedByteLength = descriptor(nativeTyped, "byteLength")!.get!;
const floorIndex = Math.floor;
const ceilIndex = Math.ceil;
const minIndex = Math.min;
const maxIndex = Math.max;
// Bound the additional indexed slots per backing. Enable on measured engines.
const confirmScan = 128;
const maxIndexedSlots = 32768;
const maxWritesWithoutScan = 32;

class CommittedTypedView extends OwnedView {
    getPrototypeOf() {
        return this.node.prototype;
    }

    declare private releaseSnapshotIndices: (() => void) | undefined;

    constructor(node: OwnedNode, scan?: SnapshotScan) {
        super(node);
        this.releaseSnapshotIndices = undefined;
        const { buffer, length } = node.bytes!;
        let cached: ByteBacking | undefined;
        const trackScan =
            forwardLiveIndices &&
            (scan || node.bytes!.construct === indexedType) &&
            length >= confirmScan &&
            length <= maxIndexedSlots;
        let next = 0;
        let completedScan = false;
        this.get = (target, key, receiver) => {
            if (key === "length") return length;
            if (typeof key === "string") {
                const index = +key;
                if (
                    index >= 0 &&
                    index < length &&
                    index % 1 === 0 &&
                    `${index}` === key
                ) {
                    const data: ArrayBuffer = buffer.data;
                    if (cached?.buffer !== data)
                        cached = byteBacking(node, data);
                    if (trackScan && index === next) {
                        next++;
                        if (scan && next === confirmScan) {
                            next = 0;
                            this.forwardSnapshotIndices(
                                target,
                                cached.view,
                                length,
                                scan,
                            );
                            return cached.view[index];
                        }
                        if (
                            completedScan &&
                            next === confirmScan &&
                            indexedViewOf(buffer) === undefined
                        ) {
                            completedScan = false;
                            next = 0;
                            this.forwardIndices(target, cached.view);
                        }
                        if (next === length) {
                            completedScan = true;
                            next = 0;
                        }
                    } else if (trackScan) next = index === 0 ? 1 : 0;
                    return cached.view[index];
                }
            }
            if (key === "slice")
                return (start?: unknown, end?: unknown) =>
                    sliceCommitted(node, start, end);
            return super.get(target, key, receiver);
        };
    }

    private forwardSnapshotIndices(
        target: object,
        raw: any,
        length: number,
        scan: SnapshotScan,
    ) {
        // Only one historical mirror per store. A held older version falls
        // back to its own bytes, and never retains the mutable source graph.
        if (scan.current)
            readSnapshotReference!(scan.current)?.releaseSnapshotIndices?.();
        const read = this.get;
        const mirror = new IndexArray<number | bigint>(length);
        setIndexPrototype(mirror, null);
        for (let i = 0; i < length; i++) mirror[i] = raw[i];
        setIndexPrototype(
            mirror,
            new Proxy(allocateIndexTarget(null), { get: read }),
        );
        setIndexPrototype(target, mirror);
        this.releaseSnapshotIndices = () => {
            this.get = read;
            setIndexPrototype(target, this.node.prototype);
            this.releaseSnapshotIndices = undefined;
        };
        scan.current = new SnapshotReference(this);
        defineOwnProperty(this, "get", { value: undefined, writable: true });
    }

    private forwardIndices(target: any, raw: any) {
        const node = this.node;
        const { buffer, length, offset } = node.bytes!;
        const elementSize = applyFunction(getTypedByteLength, raw, []) / length;
        // Only primitive index values go on this hidden prototype. All other
        // reads keep their original receiver and the public traps guard writes.
        const mirror = new IndexArray<number | bigint>(length);
        setIndexPrototype(mirror, null);
        // Observe both ends: repeated reads of just the first slot are sparse.
        const last = length - 1;
        const lastKey = `${last}`;
        for (let i = 1; i < last; i++) mirror[i] = raw[i];
        const read = this.get;
        let writesSinceScan = 0;
        let sawStart = false;
        const methods = new Proxy(allocateIndexTarget(null), {
            get(t, key, receiver) {
                if (key === "0") {
                    sawStart = true;
                    return raw[0];
                }
                if (key === lastKey) {
                    if (sawStart) writesSinceScan = 0;
                    sawStart = false;
                    return raw[last];
                }
                return read(t, key, receiver);
            },
        });
        setIndexPrototype(mirror, methods);
        setIndexPrototype(target, mirror);
        const stop = (retire: boolean) => {
            this.get = read;
            setIndexPrototype(target, node.prototype);
            setIndexedView(buffer, retire ? null : undefined);
        };
        setIndexedView(buffer, {
            release: () => stop(true),
            changed(firstByte, width) {
                if (++writesSinceScan === maxWritesWithoutScan) {
                    stop(false);
                    return;
                }
                const relative = (firstByte - offset) / elementSize;
                if (width === elementSize && relative % 1 === 0) {
                    if (relative > 0 && relative < last)
                        mirror[relative] = raw[relative];
                    return;
                }
                const start = maxIndex(1, floorIndex(relative));
                const end = minIndex(
                    last,
                    ceilIndex((firstByte + width - offset) / elementSize),
                );
                for (let i = start; i < end; i++) mirror[i] = raw[i];
            },
        });
        // Absent get enables ordinary property lookup through the target.
        defineOwnProperty(this, "get", { value: undefined, writable: true });
    }
}
