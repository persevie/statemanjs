/* eslint-disable @typescript-eslint/no-explicit-any -- owned graph slots have heterogeneous native backing. */
import {
    cloneBacking,
    copyDenseOwnedArray,
    defineOwnedData,
    freezeOwnedData,
    hasOwnedView,
    hasKnownDenseSlots,
    isDenseOwnedArray,
    isFrozenOwnedData,
    isSealedOwnedData,
    knownOwnedArrayGap,
    nativeArrayFrom,
    OwnedGraph,
    OwnedNode,
    publishScalarRecord,
    recognizeHandle,
    registerOwnedView,
    sealOwnedData,
    canWeakenOwners,
    derefOwner,
    noOwners,
    ownerReference,
    type SnapshotOwner,
} from "../shared/ownedGraph";
import { uncurry } from "../shared/nativeCalls";
import { observeSnapshotArray } from "./ownedArrayAppend";
import {
    attachCollectionVersion,
    createSnapshotTypedView,
    viewValue,
} from "./ownedViews";
import {
    collectionVersion,
    rememberCollection,
} from "./ownedCollectionVersions";

type PendingNode = {
    next?: PendingNode;
    source: OwnedNode;
    version: OwnedNode;
    dense?: boolean;
    primitiveCopy?: boolean;
    keys?: PropertyKey[];
    cached?: DenseBranch;
    retired?: DenseBranch;
    // A patched array: only this slot of the copied version is rebuilt.
    patchSlot?: number;
};

// Record and array nodes rebuilt by one projection, in visit order. Each
// entry takes four slots: source node, version, own keys of a record (or
// undefined), and how the version was built (`Fill`).
type Touched = unknown[];
// A short path visited only some children.
const partialFill = 0;
// The generic path visited every child.
const fullFill = 1;
// The generic path copied a dense array that holds only primitives.
const primitiveFill = 2;
// A dirty array copied its version and rebuilt its one changed child.
const patchFill = 3;
type Fill =
    | typeof partialFill
    | typeof fullFill
    | typeof primitiveFill
    | typeof patchFill;

type DenseBranch = {
    version: OwnedNode;
    // The private backing can grow past the prefix captured in version.data.
    backing: readonly unknown[];
    dirty: Set<number>;
    stale: false | "structure" | "row";
    origin: number;
    positionsRemoved?: true;
    copySource?: unknown[];
    recordsIndexed?: true;
    slowFreezes: number;
    // A successful trim arms the next append. Only then remember the shorter version.
    tailBase: WeakRef<OwnedNode> | true | undefined;
};
type Position = { branch: DenseBranch; index: number };
// The state of one `project` call shared with `visit`.
type Projection = {
    readonly index: DenseIndex;
    readonly seen: Map<OwnedNode, OwnedNode>;
    readonly incremental: boolean;
    readonly appended: OwnedNode | undefined;
    readonly touched: Touched | undefined;
    // `visit` bound to this projection, for the settle helpers.
    readonly visit: (source: any) => any;
    pending: PendingNode | undefined;
    independent: OwnedNode | undefined;
};
type DenseIndex = {
    branches: WeakMap<OwnedNode, DenseBranch>;
    positions: WeakMap<OwnedNode, Position | Position[]>;
    // Multiple editable branches can share the same groups of old positions.
    structuralArray: DenseBranch | false | undefined;
    appended?: OwnedNode;
};

const ownSnapshotKeys = Reflect.ownKeys;
const isEnumerable = uncurry(Object.prototype.propertyIsEnumerable);
const arrayPrototype = Array.prototype;
const defineArrayTail = Object.defineProperty;
const setPrototype = Object.setPrototypeOf;
const sameSlot = Object.is;
const forEachMapEntry = uncurry(Map.prototype.forEach);
const forEachSetEntry = uncurry(Set.prototype.forEach);
const storeMapEntry = uncurry(Map.prototype.set);
const storeSetEntry = uncurry(Set.prototype.add);
const TailReference = typeof WeakRef === "function" ? WeakRef : undefined;
const readTailReference =
    TailReference &&
    (uncurry(TailReference.prototype.deref) as (
        reference: WeakRef<OwnedNode>,
    ) => OwnedNode | undefined);
const dirtySlotCount = uncurry(
    Object.getOwnPropertyDescriptor(Set.prototype, "size")!.get!,
);
const toSpliced = (
    arrayPrototype as { toSpliced?: typeof Array.prototype.toSpliced }
).toSpliced;
const copyMutableSlots = toSpliced && uncurry(toSpliced);

// Snapshot version reuse. `OwnedNode.reuse` holds the
// version built for the node's current edges, `dirtyReuse` or
// `unusableReuse`. The version's own `owner` slot, unused by versions
// otherwise, is `undefined` while the version is clean. An array whose only
// change lies in one child's subtree keeps its version there, marked with
// that child's previous version, so that it can patch the one slot.
const sentinels = new OwnedGraph();
// The node's own slot, a child of a record, a second child of an array, or a
// child without a version changed: every child is visited at the next
// projection, the registered edges stay valid.
const dirtyReuse = new OwnedNode(sentinels, "record", null, undefined);
// A child of another kind, or a sparse array: rebuilt on every projection
// until a structural notification replaces the edges.
const unusableReuse = new OwnedNode(sentinels, "record", null, undefined);
// Never clean: `visit` returns a version as clean after one owner check.
dirtyReuse.owner = dirtyReuse;
unusableReuse.owner = dirtyReuse;
const isOwnerList = Array.isArray;
// Bound at load time, invocation included: a replaced `.call` property must
// never receive a private array of owned nodes.
const findSlot = uncurry(arrayPrototype.indexOf);

function privateList<T>(): T[] {
    const list: T[] = [];
    setPrototype(list, null);
    return list;
}

// An owner counts while it holds a version, clean or dirty: only then do its
// ancestors depend on this child.
function activeOwner(owner: OwnedNode | undefined) {
    const state = owner?.reuse;
    return state !== undefined && state !== unusableReuse;
}

// One step of a walk into an active owner. Dropping removes its state and
// goes on. Marking records that the child whose previous version is `mark`
// (undefined: a child without a version) changed, and returns the owner's
// previous version as the mark for the step above, or undefined to stop:
// every registered ancestor of a dirty node is dirty or uncached.
function reachOwner(
    owner: OwnedNode,
    drop: boolean,
    mark: OwnedNode | undefined,
): OwnedNode | undefined {
    if (drop) {
        owner.reuse = undefined;
        return owner;
    }
    const version = owner.reuse!;
    if (version === dirtyReuse) return;
    // Only arrays patch, so only their versions carry a mark. A record's
    // version stays unread here: it is usually far from the edited nodes.
    if (owner.kind !== "array") {
        owner.reuse = dirtyReuse;
        return version;
    }
    const changed = version.owner;
    if (changed === undefined) {
        if (mark !== undefined) version.owner = mark;
        else owner.reuse = dirtyReuse;
        return version;
    }
    if (changed !== mark) owner.reuse = dirtyReuse;
}

// Marks (drop = false) or removes (drop = true) the cached versions of every
// registered ancestor. Inactive and collected references are pruned on the way.
// Walks run no application code and never nest, so they share one stack of
// pairs: an owner and the mark for the step above it.
const ownerStack = privateList<OwnedNode | undefined>();

function reachOwners(start: OwnedNode, drop: boolean, startMark?: OwnedNode) {
    let depth = 0;
    let node: OwnedNode | undefined = start;
    let mark = startMark;
    while (node) {
        let next: OwnedNode | undefined;
        let nextMark: OwnedNode | undefined;
        const owner: SnapshotOwner | undefined = node.owner;
        if (owner === undefined || owner === noOwners) {
            // No registered parent.
        } else if (owner instanceof OwnedNode) {
            if (activeOwner(owner)) {
                nextMark = reachOwner(owner, drop, mark);
                if (nextMark !== undefined) next = owner;
            }
        } else if (!isOwnerList(owner)) {
            const parent = derefOwner(owner);
            if (!activeOwner(parent)) node.owner = noOwners;
            else {
                nextMark = reachOwner(parent!, drop, mark);
                if (nextMark !== undefined) next = parent;
            }
        } else {
            let kept = 0;
            for (let i = 0; i < owner.length; i++) {
                const reference = owner[i];
                const parent = derefOwner(reference);
                if (!activeOwner(parent)) continue;
                owner[kept++] = reference;
                const above = reachOwner(parent!, drop, mark);
                if (above === undefined) continue;
                if (next === undefined) {
                    next = parent;
                    nextMark = above;
                } else {
                    ownerStack[depth++] = parent;
                    ownerStack[depth++] = above;
                }
            }
            // Weak mode never returns to a strong owner.
            if (kept === 0) node.owner = noOwners;
            else if (kept === 1) node.owner = owner[0];
            else owner.length = kept;
        }
        if (next === undefined && depth > 0) {
            nextMark = ownerStack[--depth];
            next = ownerStack[--depth];
            ownerStack[depth] = ownerStack[depth + 1] = undefined;
        }
        node = next;
        mark = nextMark;
    }
}

// A scalar slot of `node` changed. The usual chain of
// strong owners is walked here without calls, the same transitions as
// `reachOwner`: an edit commits before the walk code is optimized.
function markReuseDirty(start: OwnedNode) {
    const state = start.reuse;
    // A node that was already dirty has dirty or uncached ancestors.
    if (state === dirtyReuse) return;
    let mark: OwnedNode | undefined;
    if (state !== undefined && state !== unusableReuse) {
        // The version stays reachable from the marks above: their patches
        // look up its slot in the parent's previous version.
        start.reuse = dirtyReuse;
        mark = state;
    }
    let node = start;
    let owner = node.owner;
    while (owner instanceof OwnedNode && owner !== noOwners) {
        const version = owner.reuse;
        if (
            version === undefined ||
            version === unusableReuse ||
            version === dirtyReuse
        )
            return;
        if (owner.kind !== "array") owner.reuse = dirtyReuse;
        else {
            const changed = version.owner;
            if (changed !== undefined) {
                if (changed !== mark) owner.reuse = dirtyReuse;
                return;
            }
            if (mark !== undefined) version.owner = mark;
            else owner.reuse = dirtyReuse;
        }
        mark = version;
        node = owner;
        owner = node.owner;
    }
    // Weak references and owner lists.
    if (owner !== undefined && owner !== noOwners)
        reachOwners(node, false, mark);
}

// Whether marking or dropping can change anything: a node with neither a
// state nor a registered owner has an empty walk.
function hasReuseLinks(node: OwnedNode) {
    const owner = node.owner;
    return (
        node.reuse !== undefined || (owner !== undefined && owner !== noOwners)
    );
}

// The node's edges may have changed: forget its state and every cached ancestor.
function dropReuse(node: OwnedNode) {
    node.reuse = undefined;
    reachOwners(node, true);
}

// Caches a clean version. A version returned again by another cache path
// must not keep a mark from an earlier period.
function keepVersion(node: OwnedNode, version: OwnedNode) {
    version.owner = undefined;
    node.reuse = version;
}

// Registers parent as an owner of child. The child keeps a strong reference
// only while it cannot outlive that parent; a second active owner switches it
// to weak references.
function addOwner(child: OwnedNode, parent: OwnedNode) {
    const owner = child.owner;
    if (owner === undefined) {
        child.owner = parent;
        return;
    }
    if (owner === parent) return;
    if (owner === noOwners) {
        child.owner = ownerReference(parent);
        return;
    }
    if (owner instanceof OwnedNode) {
        // Only a missed transition to weak mode reaches here.
        child.owner = activeOwner(owner)
            ? weakPair(ownerReference(owner), ownerReference(parent))
            : parent;
        return;
    }
    if (!isOwnerList(owner)) {
        const known = derefOwner(owner);
        if (known === parent) return;
        child.owner = activeOwner(known)
            ? weakPair(owner, ownerReference(parent))
            : ownerReference(parent);
        return;
    }
    let length = owner.length;
    if (derefOwner(owner[length - 1]) === parent) return;
    // Compact at powers of two so retired references cost amortized O(1):
    // drop collected, inactive and repeated owners.
    if (length >= 8 && (length & (length - 1)) === 0) {
        let kept = 0;
        addCompacted(parent);
        for (let i = 0; i < length; i++) {
            const known = derefOwner(owner[i]);
            if (!activeOwner(known) || hasCompacted(known)) continue;
            addCompacted(known);
            owner[kept++] = owner[i];
        }
        clearCompacted();
        owner.length = length = kept;
    }
    owner[length] = ownerReference(parent);
}

// Scratch set for compaction, with native methods bound at load time.
const compacted = new Set<OwnedNode | undefined>();
const addCompacted = Set.prototype.add.bind(compacted);
const hasCompacted = Set.prototype.has.bind(compacted);
const clearCompacted = Set.prototype.clear.bind(compacted);

function weakPair(first: WeakRef<OwnedNode>, second: WeakRef<OwnedNode>) {
    const list = privateList<WeakRef<OwnedNode>>();
    list[0] = first;
    list[1] = second;
    return list;
}

// A dense array of distinct scalar records served by its fresh branch
// never gets a version; settling it only removes its state and its owners'
// states. Without a state it has no active owner (every removal of a state
// also removes it from all registered ancestors), so that settling would
// change nothing and the node stays out of the list.
function indexServed(source: OwnedNode, branch: DenseBranch) {
    return (
        source.reuse === undefined &&
        branch.recordsIndexed === true &&
        branch.backing === source.data &&
        branch.backing.length !== 0
    );
}

// Records a node rebuilt by the current projection for settling.
// Unusable nodes settle to nothing; they stay out of the list.
function touchVersion(
    touched: Touched,
    source: OwnedNode,
    version: OwnedNode,
    fill: Fill,
    keys?: PropertyKey[],
) {
    if (source.reuse === unusableReuse) return;
    const at = touched.length;
    touched[at] = source;
    touched[at + 1] = version;
    touched[at + 2] = keys;
    touched[at + 3] = fill;
}

// Verdicts of `registerChildren`.
const reusableChildren = 0;
const changedChildren = 1;
const unusableChildren = 2;

// One pass registers `node` as an owner while checking its children.
// If the check fails, the registrations name an uncached node, which later
// passes treat as inactive and replace. A function of its own: inside the
// settling loop this loop lost its optimized code to the loop's deopts and
// ran a 4 096-child array in the interpreter.
function registerChildren(
    node: OwnedNode,
    data: any,
    keys: PropertyKey[] | undefined,
) {
    const count = keys ? keys.length : data.length;
    let verdict = reusableChildren;
    for (let i = 0; i < count; i++) {
        const child = data[keys ? keys[i] : i];
        if (!(child instanceof OwnedNode)) continue;
        const childKind = child.kind;
        if (childKind !== "record" && childKind !== "array")
            return unusableChildren;
        if (verdict === reusableChildren) {
            // Reusable under a cached parent: a clean node (never a sentinel,
            // which carries an owner value), or a published scalar record.
            const childState = child.reuse;
            if (
                childState !== undefined
                    ? childState.owner === undefined
                    : childKind === "record" && isFrozenOwnedData(child.data)
            )
                addOwner(child, node);
            else {
                verdict = changedChildren;
                // Arrays stop at the first child that is not reusable.
                if (!keys) break;
            }
        }
    }
    return verdict;
}

// A dirty array whose only change lies in one child's subtree copies
// its version and rebuilds that slot. The mark names the child's version in
// the dirty version, so the slot holding it is the child's slot. A child held
// in two slots fills both with the same version; then the generic path runs
// Returns the slot, or -1.
function patchedSlot(version: OwnedNode, mark: OwnedNode) {
    const previous = version.live as unknown[];
    const changed = mark.live;
    const slot = findSlot(previous, changed);
    // `indexOf` has a native fast path for frozen arrays; `lastIndexOf` has none.
    return slot !== -1 && findSlot(previous, changed, slot + 1) === -1
        ? slot
        : -1;
}

// The mutable source stays private while each published version is frozen.
function copyCachedVersion(branch: DenseBranch, prototype: object | null) {
    const previous = branch.version.live as readonly unknown[];
    if (!copyMutableSlots || !branch.recordsIndexed)
        return copyDenseOwnedArray(previous, prototype);
    let source = branch.copySource;
    if (!source) {
        // Dense null-prototype histories have no iterator to consult.
        // Build a normal private array directly to preserve native copy speed.
        source =
            prototype === null
                ? nativeArrayFrom(previous)
                : copyDenseOwnedArray(previous, prototype);
        branch.copySource = source;
    }
    const result = copyMutableSlots(source, 0, 0);
    if (prototype === null) setPrototype(result, null);
    return result;
}

// Some engines change every index descriptor individually when freezing an
// array. Only sample a large branch that is already publishing dense copies.
const freezeClock = Date.now;
const closeArray = Object.preventExtensions;
const lockedLength = { __proto__: null, writable: false } as PropertyDescriptor;

function freezeDenseVersion(result: unknown[], branch: DenseBranch) {
    if (branch.slowFreezes === 3) {
        const slot = {
            __proto__: null,
            value: undefined as unknown,
            enumerable: true,
            configurable: false,
            writable: false,
        };
        for (let i = 0; i < result.length; i++) {
            slot.value = result[i];
            defineArrayTail(result, i, slot);
        }
        defineArrayTail(result, "length", lockedLength);
        closeArray(result);
        return;
    }
    const start = freezeClock();
    freezeOwnedData(result);
    branch.slowFreezes =
        freezeClock() - start >= 2 ? branch.slowFreezes + 1 : -1;
}

// A dense private array owns every slot. Only primitives may bypass projection.
function hasOnlyPrimitives(data: readonly unknown[]) {
    for (let i = 0; i < data.length; i++) {
        const value = data[i];
        if (value !== null && typeof value === "object") return false;
    }
    return true;
}

// A published scalar record can stay in its dense branch if its replacement
// contains no owned child, including under symbol and non-enumerable keys.
function remainsScalarRecord(
    node: OwnedNode,
    staged?: Record<PropertyKey, unknown>,
) {
    if (!staged || node.kind !== "record" || !isFrozenOwnedData(node.data))
        return false;
    const keys = ownSnapshotKeys(staged);
    for (let i = 0; i < keys.length; i++)
        if (staged[keys[i]] instanceof OwnedNode) return false;
    return true;
}

function invalidateRow(position: Position, scalar: boolean) {
    if (scalar && !position.branch.stale)
        position.branch.dirty.add(currentPosition(position));
    else position.branch.stale = "row";
}

function addPosition(
    positions: DenseIndex["positions"],
    leaf: OwnedNode,
    position: Position,
) {
    const known = positions.get(leaf);
    if (!known) positions.set(leaf, position);
    else if (Array.isArray(known))
        defineOwnedData(known, known.length, position);
    else positions.set(leaf, [known, position]);
    return known === undefined;
}

function keepPositions(
    positions: DenseIndex["positions"],
    leaf: OwnedNode,
    remaining: Position[],
) {
    if (remaining.length)
        positions.set(leaf, remaining.length === 1 ? remaining[0] : remaining);
    else positions.delete(leaf);
}

function currentPosition({ branch, index }: Position) {
    const relative = index - branch.origin;
    return relative < 0 ? relative + branch.version.data.length : relative;
}

function positionInBranch(
    positions: DenseIndex["positions"],
    branch: DenseBranch,
    leaf: OwnedNode,
) {
    const known = positions.get(leaf);
    if (!Array.isArray(known))
        return known?.branch === branch ? known : undefined;
    for (let i = 0; i < known.length; i++)
        if (known[i].branch === branch) return known[i];
    return undefined;
}

// Structural commits retire the capture. Between reads, scalar writes can
// replace frozen row backings or primitive slots, but cannot change topology.
export class ArrayCapture {
    declare private seed: unknown[] | undefined;
    declare private revision: number | undefined;
    declare readonly source: OwnedNode;

    constructor(source: OwnedNode) {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.seed = undefined;
        this.revision = undefined;
        this.source = source;
    }

    read(revision: number, row?: OwnedNode | true) {
        const seed = this.seed;
        const adjacent =
            this.revision !== undefined && revision === this.revision + 1;
        if (seed && copyMutableSlots) {
            const { data, prototype } = this.source;
            const graph = new OwnedGraph();
            if (adjacent && row instanceof OwnedNode && row.kind === "record") {
                let slot = findSlot(data, row);
                if (slot >= 0) {
                    const value = this.publishRow(graph, row);
                    do {
                        seed[slot] = value;
                        slot = findSlot(data, row, slot + 1);
                    } while (slot >= 0);
                }
            } else {
                for (let i = 0; i < data.length; i++) {
                    const entry = data[i];
                    if (!(entry instanceof OwnedNode)) seed[i] = entry;
                    else if (entry.data !== seed[i])
                        seed[i] = this.publishRow(graph, entry);
                }
            }
            const result = copyMutableSlots(seed, 0, 0);
            if (prototype === null) setPrototype(result, null);
            const version = new OwnedNode(graph, "array", prototype, result);
            version.live = freezeOwnedData(result);
            registerOwnedView(result, version);
            this.revision = revision;
            return result;
        }
        const result = OwnedSnapshot.capture(this.source);
        // Composite rows and cycles require a separate private graph.
        this.seed =
            this.revision !== undefined &&
            copyMutableSlots &&
            hasKnownDenseSlots(this.source.data) &&
            recognizeHandle(result)?.node?.data === result
                ? copyDenseOwnedArray(result, this.source.prototype)
                : undefined;
        this.revision = revision;
        return result;
    }

    private publishRow(graph: OwnedGraph, row: OwnedNode) {
        return isFrozenOwnedData(row.data)
            ? row.data
            : publishScalarRecord(graph, sealOwnedData(row.data));
    }
}

export class OwnedSnapshot {
    declare private readonly versions: OwnedGraph;
    declare private readonly leaves: WeakMap<object, OwnedNode>;
    declare private index: DenseIndex | undefined;
    declare private separatedSparseBackings: WeakSet<object> | undefined;
    declare private independentRoot: OwnedNode | undefined;
    declare private revision: number;
    declare private value: unknown;

    // Only the store's root reader receives every commit notification, so
    // only it may cache versions on owned nodes.
    declare private readonly reusesVersions: boolean;
    // Nodes touched by the current projection. Emptied after
    // settling, so it holds nothing between reads.
    declare private readonly touched: Touched | undefined;

    constructor(reusesVersions = false) {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.versions = new OwnedGraph();
        this.leaves = new WeakMap();
        this.index = undefined;
        this.separatedSparseBackings = undefined;
        this.independentRoot = undefined;
        this.revision = -1;
        this.value = undefined;
        this.reusesVersions = reusesVersions && canWeakenOwners;
        this.touched = this.reusesVersions ? privateList() : undefined;
    }

    static capture(root: OwnedNode) {
        // A path capture cannot receive future change notifications.
        return new OwnedSnapshot().project(root, undefined, false);
    }

    read(root: unknown, revision: number, row?: OwnedNode | true) {
        if (this.revision !== revision) {
            try {
                const adjacent = revision === this.revision + 1;
                this.value =
                    adjacent &&
                    row === root &&
                    this.independentRoot &&
                    this.independentRoot === root
                        ? this.projectIndependentRoot(this.independentRoot)
                        : this.project(
                              root,
                              adjacent ? this.index?.appended : undefined,
                              true,
                          );
            } catch (error) {
                // Nothing settles after a failed projection.
                if (this.touched !== undefined) this.touched.length = 0;
                this.invalidate();
                throw error;
            }
            this.revision = revision;
        }
        return this.value;
    }

    private projectIndependentRoot(root: OwnedNode) {
        const { data, prototype } = root;
        const keys = ownSnapshotKeys(data);
        const previous = this.value as Record<PropertyKey, unknown>;
        let result: Record<PropertyKey, unknown> | undefined;
        for (const key of keys) {
            if (data[key] instanceof OwnedNode) {
                result = Object.create(prototype);
                break;
            }
        }
        if (!result)
            return isFrozenOwnedData(data)
                ? data
                : publishScalarRecord(this.versions, sealOwnedData(data));

        for (const key of keys) {
            const item = data[key];
            const value = item instanceof OwnedNode ? previous[key] : item;
            const enumerable = isEnumerable(data, key);
            if (enumerable && !(key in result)) result[key] = value;
            else defineOwnedData(result, key, value, enumerable);
        }
        const version = new OwnedNode(
            this.versions,
            "record",
            prototype,
            result,
        );
        version.live = result;
        registerOwnedView(result, version);
        return freezeOwnedData(result);
    }

    // A clean cached version stays valid until a commit marks it, so a path
    // read returns it without a capture. Only the root reader
    // writes `reuse`; without it the field is empty.
    static cleanVersion(node: OwnedNode) {
        const known = node.reuse;
        return known !== undefined && known.owner === undefined
            ? known.live
            : undefined;
    }

    cachedAt(revision: number) {
        return this.revision === revision ? this.value : undefined;
    }

    publishedBranch(node: OwnedNode, revision: number) {
        if (this.revision !== revision) return;
        if (node.kind === "array") {
            const branch = this.index?.branches.get(node);
            return branch && !branch.stale ? branch.version.live : undefined;
        }
        const leaf = this.leaves.get(node.data);
        return leaf && viewValue(leaf);
    }

    discardInvalidatedVersion() {
        if (this.index) return;
        this.value = undefined;
        this.revision = -1;
    }

    invalidate(mutated?: OwnedNode) {
        // An in-place edit may change the node's edges. A replaced root does
        // not affect versions cached on the nodes themselves.
        if (mutated && this.reusesVersions) dropReuse(mutated);
        // These historical leaves own a copy of the pre-edit backing.
        if (
            mutated?.kind === "buffer" ||
            mutated?.kind === "map" ||
            mutated?.kind === "set"
        )
            this.leaves.delete(mutated.data);
        this.independentRoot = undefined;
        this.index = undefined;
    }

    canExtendBacking(node: OwnedNode, revision: number) {
        if (this.revision !== revision) return false;
        const branch = this.index?.branches.get(node);
        return (
            !!branch &&
            !branch.stale &&
            branch.backing === node.data &&
            branch.version.data.length === node.data.length
        );
    }

    structureChanged(
        nodes: Iterable<OwnedNode>,
        appended?: OwnedNode,
        staged?: ReadonlyMap<OwnedNode, Record<PropertyKey, unknown>>,
    ) {
        let index = this.index;
        if (!index) {
            if (this.reusesVersions) for (const node of nodes) dropReuse(node);
            return;
        }
        this.independentRoot = undefined;
        const before = appended && index.branches.get(appended);
        index.appended =
            appended &&
            before &&
            !before.stale &&
            before.backing === appended.data
                ? appended
                : undefined;
        // At enrollment these arrays and their scalar rows could not hide
        // a path to another indexed array. Everything else may cut such a path.
        for (const node of nodes) {
            if (this.reusesVersions) dropReuse(node);
            if (!index) continue;
            const branch = index.branches.get(node);
            if (branch) {
                if (!branch.stale) branch.stale = "structure";
                const structural = index.structuralArray;
                if (structural === undefined) index.structuralArray = branch;
                else if (structural && structural !== branch)
                    index.structuralArray = false;
                continue;
            }
            const position = index.positions.get(node);
            if (!position) {
                this.index = index = undefined;
                continue;
            }
            const scalar = remainsScalarRecord(node, staged?.get(node));
            if (Array.isArray(position)) {
                for (const item of position) invalidateRow(item, scalar);
            } else invalidateRow(position, scalar);
        }
    }

    scalarChanged(node: OwnedNode, key?: string | symbol) {
        // A node without a state or a registered owner has nothing to mark.
        if (this.reusesVersions) markReuseDirty(node);
        const index = this.index;
        if (!index) return;
        if (node.kind === "array") {
            const branch = index.branches.get(node);
            if (branch && typeof key === "string")
                branch.dirty.add(Number(key));
            return;
        }
        const position = index.positions.get(node);
        if (Array.isArray(position)) {
            for (const item of position)
                item.branch.dirty.add(currentPosition(item));
        } else if (position) {
            position.branch.dirty.add(currentPosition(position));
        }
    }

    private rememberDense(
        index: DenseIndex,
        source: OwnedNode,
        version: OwnedNode,
        primitives = false,
    ) {
        const data = source.data as unknown[];
        const branch: DenseBranch = {
            version,
            backing: data,
            dirty: new Set(),
            slowFreezes: 0,
            copySource: undefined,
            stale: false,
            origin: 0,
            tailBase: undefined,
        };
        index.branches.set(source, branch);
        if (primitives) return;
        let allDistinctRecords = true;
        for (let i = 0; i < data.length; i++) {
            const leaf = data[i];
            if (!(leaf instanceof OwnedNode)) {
                allDistinctRecords = false;
                continue;
            }
            if (!addPosition(index.positions, leaf, { branch, index: i }))
                allDistinctRecords = false;
        }
        if (allDistinctRecords) branch.recordsIndexed = true;
    }

    private forgetDense(
        index: DenseIndex,
        source: OwnedNode,
        branch: DenseBranch,
        shared: Set<OwnedNode> | undefined,
    ) {
        index.branches.delete(source);
        // A dense backing can have a null prototype and no iterator.
        for (let i = 0; i < branch.version.data.length; i++) {
            const leaf = branch.backing[i];
            if (!(leaf instanceof OwnedNode)) continue;
            const known = index.positions.get(leaf);
            if (Array.isArray(known)) {
                if (shared?.has(leaf)) continue;
                (shared ??= new Set()).add(leaf);
                const remaining = known.filter(({ branch: owner }) => {
                    if (!owner.stale) return true;
                    // Other stale branches may still try to reuse their index.
                    if (owner !== branch) owner.positionsRemoved = true;
                    return false;
                });
                keepPositions(index.positions, leaf, remaining);
            } else if (known?.branch.stale) {
                if (known.branch !== branch)
                    known.branch.positionsRemoved = true;
                index.positions.delete(leaf);
            }
        }
        return shared;
    }

    private projectPermutation(
        index: DenseIndex,
        source: OwnedNode,
        version: OwnedNode,
        branch: DenseBranch,
        visit: (source: OwnedNode) => unknown,
    ): number | undefined {
        const data = source.data as unknown[];
        const previousLength = branch.version.data.length;
        const removedOne = data.length + 1 === previousLength;
        if (
            branch.positionsRemoved ||
            (data.length !== previousLength && !removedOne)
        )
            return 0;

        const previous = branch.version.data as unknown[];
        const result = version.live as unknown[];
        const used = new Uint8Array(previousLength);
        const positions = new Array<Position>(data.length);
        setPrototype(positions, null);
        for (let i = 0; i < data.length; i++) {
            const leaf = data[i];
            if (!(leaf instanceof OwnedNode)) return i;
            const position = index.positions.get(leaf);
            if (
                !position ||
                Array.isArray(position) ||
                position.branch !== branch ||
                used[position.index]
            )
                return i;
            let entry = previous[currentPosition(position)];
            if (entry !== leaf.data) {
                entry = visit(leaf);
                if (entry instanceof OwnedNode) return i;
            }
            result[i] = entry;
            used[position.index] = 1;
            positions[i] = position;
        }
        if (removedOne) {
            // Distinct surviving positions leave exactly one old coordinate unused.
            let removed = 0;
            while (used[removed]) removed++;
            this.removePosition(index.positions, branch, removed);
            branch.tailBase = undefined;
        } else branch.recordsIndexed = undefined;
        for (let i = 0; i < positions.length; i++) positions[i].index = i;
        branch.origin = 0;
        branch.backing = data;
        branch.version = version;
        branch.dirty.clear();
        branch.stale = false;
        return undefined;
    }

    private projectRotation(
        index: DenseIndex,
        data: unknown[],
        version: OwnedNode,
        branch: DenseBranch,
        visit: (source: OwnedNode) => unknown,
    ) {
        const before = branch.backing;
        if (
            branch.positionsRemoved ||
            data.length !== branch.version.data.length
        )
            return false;
        const first = data[0];
        if (!(first instanceof OwnedNode)) return false;
        const position = index.positions.get(first);
        if (!position || Array.isArray(position) || position.branch !== branch)
            return false;
        const shift = currentPosition(position);
        if (shift === 0) return false;

        const previous = branch.version.data as unknown[];
        const result = version.live as unknown[];
        // Slot equality preserves the old versions only until a row is edited.
        const refreshRows =
            branch.stale === "row" || dirtySlotCount(branch.dirty) !== 0;
        let prior = shift;
        for (let i = 0; i < data.length; i++) {
            const leaf = data[i];
            let entry = previous[prior];
            if (!sameSlot(leaf, before[prior])) {
                // A sliding window may replace the final slot of the rotation.
                // All earlier slots have already been verified in order.
                if (i !== data.length - 1) return false;
                entry = leaf instanceof OwnedNode ? visit(leaf) : leaf;
                if (entry instanceof OwnedNode) return false;
                const physical = (branch.origin + prior) % data.length;
                this.removePosition(index.positions, branch, physical);
                if (leaf instanceof OwnedNode)
                    addPosition(index.positions, leaf, {
                        branch,
                        index: physical,
                    });
                branch.tailBase = undefined;
            } else if (refreshRows) {
                if (!(leaf instanceof OwnedNode)) entry = leaf;
                else if (entry !== leaf.data) {
                    entry = visit(leaf);
                    if (entry instanceof OwnedNode) return false;
                }
            }
            result[i] = entry;
            if (++prior === data.length) prior = 0;
        }

        // Old recorded positions remain valid in the rotated coordinates.
        branch.origin = position.index;
        branch.recordsIndexed = undefined;
        branch.backing = data;
        branch.version = version;
        branch.dirty.clear();
        branch.stale = false;
        return true;
    }

    private projectHeadRemoval(
        { positions, structuralArray }: DenseIndex,
        data: unknown[],
        version: OwnedNode,
        branch: DenseBranch,
        visit: (source: OwnedNode) => unknown,
    ): number | false | undefined {
        const before = branch.backing;
        if (
            // Restrict owner searches to one structural array per snapshot.
            (!branch.recordsIndexed && structuralArray !== branch) ||
            branch.positionsRemoved ||
            branch.origin !== 0 ||
            data.length + 1 !== branch.version.data.length
        )
            return false;
        const previous = branch.version.data as unknown[];
        const result = version.live as unknown[];
        for (let i = 0; i < data.length; i++) {
            const leaf = data[i];
            const old = i + 1;
            if (leaf !== before[old]) return false;
            // Reuse the verified prefix when this slot needs full projection.
            if (
                !(leaf instanceof OwnedNode) ||
                positionInBranch(positions, branch, leaf)?.index !== old
            )
                return i;
            let entry = previous[old];
            if (entry !== leaf.data) {
                entry = visit(leaf);
                if (entry instanceof OwnedNode) return i;
            }
            result[i] = entry;
        }

        this.removePosition(positions, branch, 0);
        // Distinct old positions were verified before moving any of them.
        for (let i = 0; i < data.length; i++)
            positionInBranch(positions, branch, data[i] as OwnedNode)!.index =
                i;
        branch.tailBase = undefined;
        branch.backing = data;
        branch.version = version;
        branch.dirty.clear();
        branch.stale = false;
        return undefined;
    }

    private projectAppend(
        source: OwnedNode,
        branch: DenseBranch,
        positions: DenseIndex["positions"],
        visit: (source: OwnedNode) => unknown,
    ) {
        const length = branch.version.data.length;
        if (
            !copyMutableSlots ||
            source.prototype !== arrayPrototype ||
            branch.positionsRemoved ||
            branch.origin !== 0 ||
            dirtySlotCount(branch.dirty) !== 0 ||
            source.data.length !== length + 1
        )
            return;
        const leaf = source.data[length];
        if (leaf instanceof OwnedNode && leaf.kind !== "record") return;

        // Only this tail changed since the preceding projection. Every prefix
        // slot in the seed is already a protected value of that same revision.
        const entry = leaf instanceof OwnedNode ? visit(leaf) : leaf;
        if (entry instanceof OwnedNode) return;
        const seed =
            branch.copySource ??
            copyDenseOwnedArray(
                branch.version.live as unknown[],
                arrayPrototype,
            );
        defineArrayTail(seed, length, {
            __proto__: null,
            value: entry,
            enumerable: true,
            writable: true,
            configurable: true,
        } as PropertyDescriptor);
        const snapshot = freezeOwnedData(copyMutableSlots(seed, 0, 0));
        const version = new OwnedNode(
            this.versions,
            "array",
            arrayPrototype,
            snapshot,
        );
        version.live = snapshot;
        registerOwnedView(snapshot, version);
        if (
            !(leaf instanceof OwnedNode) ||
            !addPosition(positions, leaf, { branch, index: length })
        )
            branch.recordsIndexed = undefined;
        branch.tailBase =
            branch.tailBase === true && TailReference
                ? new TailReference(branch.version)
                : undefined;
        branch.copySource = seed;
        branch.backing = source.data;
        branch.version = version;
        branch.stale = false;
        return version;
    }

    private projectTail(
        { positions }: DenseIndex,
        data: unknown[],
        version: OwnedNode,
        branch: DenseBranch,
        visit: (source: OwnedNode) => unknown,
    ) {
        const before = branch.backing;
        if (
            branch.positionsRemoved ||
            branch.origin !== 0 ||
            Math.abs(data.length - branch.version.data.length) !== 1
        ) {
            return false;
        }

        const previous = branch.version.data as unknown[];
        const result = version.live as unknown[];
        const prefix = Math.min(data.length, branch.version.data.length);
        for (let i = 0; i < prefix; i++) {
            const leaf = data[i];
            if (!sameSlot(leaf, before[i])) return false;
            let entry = leaf;
            if (leaf instanceof OwnedNode) {
                entry = previous[i];
                if (entry !== leaf.data) {
                    entry = visit(leaf);
                    if (entry instanceof OwnedNode) return false;
                }
            }
            result[i] = entry;
        }

        if (data.length > branch.version.data.length) {
            const leaf = data[prefix];
            const entry = leaf instanceof OwnedNode ? visit(leaf) : leaf;
            if (entry instanceof OwnedNode) return false;
            result[prefix] = entry;
            if (leaf instanceof OwnedNode)
                addPosition(positions, leaf, { branch, index: prefix });
            branch.tailBase =
                branch.tailBase === true && TailReference
                    ? new TailReference(branch.version)
                    : undefined;
        } else {
            this.removePosition(positions, branch, data.length);
            branch.tailBase = TailReference ? true : undefined;
        }

        branch.recordsIndexed = undefined;
        branch.backing = data;
        branch.version = version;
        branch.dirty.clear();
        branch.stale = false;
        return true;
    }

    private removePosition(
        positions: DenseIndex["positions"],
        branch: DenseBranch,
        index: number,
    ) {
        const relative = index - branch.origin;
        const leaf =
            branch.backing[
                relative < 0 ? relative + branch.version.data.length : relative
            ];
        if (!(leaf instanceof OwnedNode)) return;
        const known = positions.get(leaf);
        if (Array.isArray(known)) {
            keepPositions(
                positions,
                leaf,
                known.filter(
                    (position) =>
                        position.branch !== branch || position.index !== index,
                ),
            );
        } else if (known?.branch === branch && known.index === index) {
            positions.delete(leaf);
        }
    }

    private restoreTail(
        index: DenseIndex,
        data: unknown[],
        branch: DenseBranch,
        reference: WeakRef<OwnedNode>,
    ) {
        if (
            branch.positionsRemoved ||
            branch.origin !== 0 ||
            data.length + 1 !== branch.version.data.length
        )
            return undefined;
        const short = readTailReference!(reference);
        if (!short || (short.data as unknown[]).length !== data.length)
            return undefined;

        const previous = short.data as unknown[];
        for (let i = 0; i < data.length; i++) {
            const leaf = data[i];
            if (
                !sameSlot(leaf, branch.backing[i]) ||
                !sameSlot(
                    leaf instanceof OwnedNode ? leaf.data : leaf,
                    previous[i],
                )
            )
                return undefined;
        }

        this.removePosition(index.positions, branch, data.length);
        branch.tailBase = true;
        branch.recordsIndexed = undefined;
        branch.backing = data;
        branch.version = short;
        branch.dirty.clear();
        branch.stale = false;
        return short;
    }

    private project(root: unknown, appended?: OwnedNode, incremental = true) {
        // Only a full traversal can prove that no child points back to the root.
        const independent =
            incremental &&
            !this.index &&
            root instanceof OwnedNode &&
            root.kind === "record"
                ? root
                : undefined;
        const index = (this.index ??= {
            branches: new WeakMap(),
            positions: new WeakMap(),
            structuralArray: undefined,
            appended: undefined,
        });
        const projection: Projection = {
            index,
            seen: new Map(),
            incremental,
            appended,
            touched: this.touched,
            pending: undefined,
            independent,
            visit: (source) => this.visit(projection, source),
        };
        const version = this.visit(projection, root);
        let retiredAliases: Set<OwnedNode> | undefined;
        while (projection.pending) {
            const {
                source,
                version,
                keys,
                dense,
                primitiveCopy,
                cached,
                retired,
                patchSlot,
                next,
            } = projection.pending;
            projection.pending = next;
            const { data, kind } = source;
            const result = version.live as any;
            if (patchSlot !== undefined) {
                result[patchSlot] = viewValue(
                    this.visit(projection, data[patchSlot]),
                );
                freezeOwnedData(result);
                continue;
            }
            if (kind === "map" || kind === "set") {
                this.settleCollection(
                    source,
                    version,
                    projection.visit,
                    incremental,
                );
            } else {
                let reusable = false;
                let reusedPositions = false;
                if (cached) {
                    this.patchDirtySlots(cached, data, result, version);
                } else if (dense) {
                    const resumeAt = retired
                        ? this.resumeRetired(
                              index,
                              source,
                              version,
                              retired,
                              projection.visit,
                          )
                        : 0;
                    reusedPositions = resumeAt === undefined;
                    if (primitiveCopy) reusable = true;
                    else if (resumeAt !== undefined) {
                        let i = resumeAt;
                        for (; i < data.length; i++) {
                            const entry = this.visit(projection, data[i]);
                            if (entry instanceof OwnedNode) break;
                            result[i] = entry;
                        }
                        reusable = i === data.length;
                        if (!reusable) {
                            const backing = new Array(data.length);
                            // Private graph slots must never reach inherited setters.
                            setPrototype(backing, null);
                            for (let j = 0; j < i; j++) backing[j] = result[j];
                            version.data = backing;
                            for (; i < data.length; i++) {
                                const source = data[i];
                                if (
                                    source instanceof OwnedNode &&
                                    source.kind === "record" &&
                                    isFrozenOwnedData(source.data)
                                ) {
                                    // The normal projector returns this private
                                    // frozen leaf directly in both graph forms.
                                    backing[i] = result[i] = source.data;
                                    continue;
                                }
                                const entry = this.visit(projection, source);
                                backing[i] = result[i] = viewValue(entry);
                            }
                            if (source.prototype !== null)
                                setPrototype(backing, source.prototype);
                        }
                    }
                } else if (kind === "record") {
                    for (const key of keys!) {
                        const entry = viewValue(
                            this.visit(projection, data[key]),
                        );
                        const enumerable = isEnumerable(data, key);
                        if (enumerable && !(key in result)) result[key] = entry;
                        else defineOwnedData(result, key, entry, enumerable);
                    }
                } else
                    this.settleSparseArray(
                        source,
                        version,
                        result,
                        projection.visit,
                    );
                if (!reusedPositions) {
                    if (retired)
                        retiredAliases = this.forgetDense(
                            index,
                            source,
                            retired,
                            retiredAliases,
                        );
                    if (incremental && reusable)
                        this.rememberDense(
                            index,
                            source,
                            version,
                            primitiveCopy,
                        );
                }
                if (
                    kind === "array" &&
                    !cached &&
                    !primitiveCopy &&
                    source.prototype !== null
                )
                    setPrototype(result, source.prototype);
                if (
                    cached?.copySource &&
                    cached.recordsIndexed &&
                    result.length >= 4096 &&
                    cached.slowFreezes !== -1
                )
                    freezeDenseVersion(result, cached);
                else freezeOwnedData(result);
            }
        }
        const touched = this.touched;
        if (touched !== undefined && touched.length !== 0)
            this.retainVersions(touched, index);
        index.structuralArray = undefined;
        index.appended = undefined;
        if (projection.independent)
            this.independentRoot = projection.independent;
        return viewValue(version);
    }

    // One node of a projection (a method, not a closure of `project`,
    // so that its source is compiled once and no closure is created per read).
    // Cache work stays out of this method and `project`: the
    // reader without a cache pays one field read per visited node.
    private visit(p: Projection, source: any): any {
        if (!(source instanceof OwnedNode)) return source;
        const touched = p.touched;
        if (touched !== undefined) {
            // A clean node certifies its whole subtree.
            // Both sentinels and marked versions carry an owner value.
            const known = source.reuse;
            if (known !== undefined && known.owner === undefined) return known;
        }
        const { kind, data, prototype, bytes } = source;
        if (kind === "array" && p.incremental) observeSnapshotArray(data);
        // Only scalar publication freezes a committed record backing.
        if (kind === "record") {
            if (isFrozenOwnedData(data)) return data;
            // Acquisition only seals nonempty scalar records.
            if (isSealedOwnedData(data))
                return publishScalarRecord(this.versions, data);
        }
        const found =
            (kind === "record" ? undefined : this.leaves.get(data)) ??
            p.seen.get(source);
        if (found) {
            if (source === p.independent) p.independent = undefined;
            return found;
        }
        if (
            touched !== undefined &&
            kind === "array" &&
            source.reuse !== undefined
        ) {
            const patch = this.patchArray(source, p.pending);
            if (patch !== undefined) {
                p.pending = patch;
                p.seen.set(source, patch.version);
                return patch.version;
            }
        }
        if (kind === "map" || kind === "set") {
            const history = collectionVersion(data);
            if (history) {
                const version = new OwnedNode(
                    this.versions,
                    kind,
                    prototype,
                    undefined,
                );
                attachCollectionVersion(version, history);
                p.seen.set(source, version);
                if (p.incremental) this.leaves.set(data, version);
                return version;
            }
        }

        let keys: PropertyKey[] | undefined;
        if (kind === "record") {
            keys = Reflect.ownKeys(data);
            let scalar = true;
            for (let i = 0; i < keys.length; i++) {
                if (!(data[keys[i]] instanceof OwnedNode)) continue;
                scalar = false;
                break;
            }
            if (scalar) {
                return publishScalarRecord(this.versions, sealOwnedData(data));
            }
        }

        const previous =
            kind === "array" ? p.index.branches.get(source) : undefined;
        if (source === p.appended && previous?.stale === "structure") {
            const version = this.projectAppend(
                source,
                previous,
                p.index.positions,
                p.visit,
            );
            if (version) {
                p.seen.set(source, version);
                if (touched !== undefined)
                    touchVersion(touched, source, version, partialFill);
                return version;
            }
        }
        if (previous?.stale) previous.copySource = undefined;
        const cached = previous?.stale ? undefined : previous;
        if (cached && dirtySlotCount(cached.dirty) === 0) {
            p.seen.set(source, cached.version);
            if (touched !== undefined && !indexServed(source, cached))
                touchVersion(touched, source, cached.version, partialFill);
            return cached.version;
        }
        const dense = kind === "array" && !cached && isDenseOwnedArray(data);
        const tailBase = previous?.tailBase;
        if (dense && previous?.stale && tailBase && tailBase !== true) {
            const restored = this.restoreTail(
                p.index,
                data,
                previous,
                tailBase,
            );
            if (restored) {
                p.seen.set(source, restored);
                if (touched !== undefined)
                    touchVersion(touched, source, restored, partialFill);
                return restored;
            }
        }

        const primitiveCopy = Boolean(
            dense && data.length && copyMutableSlots && hasOnlyPrimitives(data),
        );
        const version = new OwnedNode(
            this.versions,
            kind,
            prototype,
            kind === "array" || kind === "record"
                ? undefined
                : kind === "map"
                  ? new Map()
                  : kind === "set"
                    ? new Set()
                    : bytes
                      ? undefined
                      : cloneBacking(source),
            bytes && { ...bytes, buffer: this.visit(p, bytes.buffer) },
        );
        p.seen.set(source, version);
        if (kind === "typed") createSnapshotTypedView(version, source);
        if (kind === "record" || kind === "array") {
            version.live =
                kind === "record"
                    ? Object.create(prototype)
                    : cached
                      ? copyCachedVersion(cached, prototype)
                      : primitiveCopy
                        ? copyMutableSlots!(data, 0, 0)
                        : dense
                          ? []
                          : new Array(data.length);
            // Fresh arrays stay private and have no inherited setters until filled.
            if (
                kind === "array" &&
                !cached &&
                (!primitiveCopy || prototype === null)
            )
                setPrototype(version.live!, null);
            // Record copies resolve other frozen versions through their
            // registered views. Dense scalar arrays also share backing.
            version.data = version.live;
            registerOwnedView(version.live!, version);
            if (
                touched !== undefined &&
                (cached === undefined || !indexServed(source, cached))
            )
                touchVersion(
                    touched,
                    source,
                    version,
                    primitiveCopy ? primitiveFill : fullFill,
                    keys,
                );
            p.pending = {
                next: p.pending,
                source,
                version,
                keys,
                dense,
                primitiveCopy,
                cached,
                retired: previous?.stale ? previous : undefined,
            };
        } else if (kind === "map" || kind === "set") {
            p.pending = { source, version, next: p.pending };
        } else if (!bytes) {
            this.leaves.set(data, version);
        }
        return version;
    }

    // Map and Set versions (kept out of the common settle loop).
    private settleCollection(
        source: OwnedNode,
        version: OwnedNode,
        visit: (source: any) => any,
        incremental: boolean,
    ) {
        const { data, kind } = source;
        if (kind === "map") {
            let scalar = true;
            forEachMapEntry(data, (value, key) => {
                if (key instanceof OwnedNode || value instanceof OwnedNode) {
                    scalar = false;
                    storeMapEntry(version.data, visit(key), visit(value));
                } else storeMapEntry(version.data, key, value);
            });
            if (scalar) {
                if (incremental) this.leaves.set(data, version);
                rememberCollection(data, version.data, true);
            }
        } else if (kind === "set") {
            let scalar = true;
            forEachSetEntry(data, (value) => {
                if (value instanceof OwnedNode) {
                    scalar = false;
                    storeSetEntry(version.data, visit(value));
                } else storeSetEntry(version.data, value);
            });
            if (scalar) {
                if (incremental) this.leaves.set(data, version);
                rememberCollection(data, version.data, false);
            }
        }
    }

    // Rebuild only the dirty slots of a cached dense branch.
    private patchDirtySlots(
        cached: DenseBranch,
        data: any,
        result: any,
        version: OwnedNode,
    ) {
        for (const i of cached.dirty) {
            // Structural edits retire this branch. Its dirty slots still hold
            // primitives or records whose own fields are all scalar.
            const leaf = data[i];
            let entry = leaf;
            if (leaf instanceof OwnedNode) {
                entry = leaf.data;
                if (!hasOwnedView(entry))
                    // Follow the same seal/freeze transition as unchanged rows.
                    publishScalarRecord(this.versions, sealOwnedData(entry));
            }
            result[i] = entry;
            if (cached.copySource) cached.copySource[i] = entry;
        }
        cached.dirty.clear();
        cached.version = version;
    }

    // Reuse the positions of a retired branch: rotation, tail, head removal or
    // permutation. Undefined means every position was reused.
    private resumeRetired(
        index: DenseIndex,
        source: OwnedNode,
        version: OwnedNode,
        retired: DenseBranch,
        visit: (source: any) => any,
    ): number | undefined {
        const data = source.data;
        const reused =
            this.projectRotation(index, data, version, retired, visit) ||
            this.projectTail(index, data, version, retired, visit);
        if (reused) return undefined;
        const head = this.projectHeadRemoval(
            index,
            data,
            version,
            retired,
            visit,
        );
        return head === false
            ? this.projectPermutation(index, source, version, retired, visit)
            : head;
    }

    // Arrays with holes, hidden or extra own keys (rare, kept apart).
    private settleSparseArray(
        source: OwnedNode,
        version: OwnedNode,
        result: any,
        visit: (source: any) => any,
    ) {
        const data = source.data;
        const gap = knownOwnedArrayGap(data);
        const fields = gap === undefined ? Reflect.ownKeys(data) : undefined;
        const count = fields?.length ?? data.length;
        const previouslySeparated = this.separatedSparseBackings?.has(data);
        let backing: Record<PropertyKey, unknown> | undefined;
        let deferred: PropertyKey | undefined;
        let manyHidden = false;
        for (let slot = 0; slot < count; slot++) {
            const key = fields ? fields[slot] : slot;
            if (key === "length" || key === gap) continue;
            const entry = visit(data[key]);
            if (
                !backing &&
                (previouslySeparated || entry instanceof OwnedNode)
            ) {
                const separated: Record<PropertyKey, unknown> = setPrototype(
                    new Array(data.length),
                    null,
                );
                // Previous own slots already contain scalar versions.
                for (let prior = 0; prior < slot; prior++) {
                    const completed = fields ? fields[prior] : prior;
                    if (completed === "length" || completed === gap) continue;
                    const value = result[completed];
                    // Both copies preserve the descriptors already
                    // installed on the prefix of the public result.
                    if (manyHidden && !isEnumerable(result, completed))
                        defineOwnedData(separated, completed, value, false);
                    else separated[completed] = value;
                }
                backing = separated;
                version.data = backing;
                if (!previouslySeparated)
                    (this.separatedSparseBackings ??= new WeakSet()).add(data);
            }
            if (!fields || isEnumerable(data, key)) {
                if (backing) backing[key] = entry;
                result[key] = viewValue(entry);
                continue;
            }
            if (!manyHidden && deferred === undefined) {
                deferred = key;
                if (backing) backing[key] = entry;
                result[key] = viewValue(entry);
                continue;
            }
            if (deferred !== undefined) {
                defineOwnedData(result, deferred, result[deferred], false);
                if (backing)
                    defineOwnedData(
                        backing,
                        deferred,
                        backing[deferred],
                        false,
                    );
                deferred = undefined;
                manyHidden = true;
            }
            defineOwnedData(result, key, viewValue(entry), false);
            if (backing) defineOwnedData(backing, key, entry, false);
        }
        if (deferred !== undefined) {
            defineOwnedData(result, deferred, result[deferred], false);
            if (backing)
                defineOwnedData(backing, deferred, backing[deferred], false);
        }
        if (backing && source.prototype !== null)
            setPrototype(backing, source.prototype);
    }

    // A dirty array whose only change lies in one child's subtree. Returns
    // the pending fill of a native copy of its version that rebuilds
    // the child's slot, or undefined for the generic path.
    private patchArray(source: OwnedNode, next: PendingNode | undefined) {
        const known = source.reuse;
        const changed = known?.owner;
        // Both sentinels carry `dirtyReuse`; clean versions returned earlier.
        if (changed === undefined || changed === dirtyReuse) return;
        const slot = patchedSlot(known!, changed as OwnedNode);
        if (slot === -1) return;
        // The slot is an own data property, so the later write reaches no
        // inherited setter.
        const result = copyDenseOwnedArray(
            known!.live as unknown[],
            source.prototype,
        );
        const version = new OwnedNode(
            this.versions,
            "array",
            source.prototype,
            result,
        );
        version.live = result;
        registerOwnedView(result, version);
        touchVersion(this.touched!, source, version, patchFill);
        const patch: PendingNode = { next, source, version, patchSlot: slot };
        return patch;
    }

    // Visit order puts a parent before every child it reached first, so the
    // reverse order settles children first. A child reached earlier through
    // another parent, or through a cycle, is still unsettled when its later
    // parent settles; that parent conservatively stays uncached.
    // One method settles the whole list: before optimization every call
    // per entry is measurable on short workloads. Only the child loop
    // has its own function.
    private retainVersions(touched: Touched, index: DenseIndex) {
        for (let at = touched.length - 4; at >= 0; at -= 4) {
            const node = touched[at] as OwnedNode;
            const version = touched[at + 1] as OwnedNode;
            const fill = touched[at + 3] as Fill;
            const state = node.reuse;
            // Edges never change without a structural notification.
            if (state === unusableReuse) continue;
            if (
                // A dense array of primitives has no edges to check or register.
                fill === primitiveFill ||
                // The registered edges are unchanged, and a full fill or a
                // patch rebuilt every dirty child. A child that lost its state
                // in this pass has already removed this state through its owners.
                (state !== undefined &&
                    state.owner !== undefined &&
                    (fill === fullFill || fill === patchFill))
            ) {
                keepVersion(node, version);
                continue;
            }
            const { data, kind } = node;
            let keys: PropertyKey[] | undefined;
            if (kind === "record") {
                // Visited records are never frozen: those are published scalars.
                keys =
                    (touched[at + 2] as PropertyKey[] | undefined) ??
                    ownSnapshotKeys(data);
            } else {
                const branch = index.branches.get(node);
                // Arrays of scalar records already patch dirty positions.
                // A fresh branch exists only for its dense backing.
                if (
                    branch !== undefined &&
                    branch.stale === false &&
                    branch.backing === data &&
                    !hasOnlyPrimitives(data)
                ) {
                    if (hasReuseLinks(node)) dropReuse(node);
                    continue;
                }
                if (!isDenseOwnedArray(data)) {
                    node.reuse = unusableReuse;
                    reachOwners(node, true);
                    continue;
                }
            }
            const verdict = registerChildren(node, data, keys);
            if (verdict === unusableChildren) {
                node.reuse = unusableReuse;
                reachOwners(node, true);
                continue;
            }
            const pure = verdict === reusableChildren;
            if (pure) keepVersion(node, version);
            else if (hasReuseLinks(node)) dropReuse(node);
        }
        touched.length = 0;
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(ArrayCapture.prototype, null);
Object.setPrototypeOf(OwnedSnapshot.prototype, null);
