import { UpdateGeneration } from "./updateGeneration";

// Native dependencies expose their revision to lazy readers without owning a subscription.
export const revisions = new WeakMap<object, () => number>();

type PhysicalRoot = { readonly revision: number };
export class RootPair {
    constructor(
        readonly first: PhysicalRoot,
        readonly second: PhysicalRoot,
    ) {}
}
class RootSet {
    declare private generation: number;
    declare private version: number;
    declare private readonly previous: number[];
    declare private readonly roots: readonly PhysicalRoot[];
    constructor(roots: readonly PhysicalRoot[]) {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.generation = -1;
        this.version = 0;
        this.roots = roots;
        this.previous = Object.setPrototypeOf([], null);
        for (let i = 0; i < roots.length; i++)
            this.previous[i] = roots[i].revision;
    }
    get revision() {
        const generation = UpdateGeneration.current;
        if (this.generation !== generation) {
            let changed = false;
            for (let i = 0; i < this.roots.length; i++) {
                const n = this.roots[i].revision;
                if (this.previous[i] !== n) {
                    this.previous[i] = n;
                    changed = true;
                }
            }
            if (changed) this.version++;
            this.generation = generation;
        }
        return this.version;
    }
}
// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(RootPair.prototype, null);
Object.setPrototypeOf(RootSet.prototype, null);

export type RootClock = PhysicalRoot | RootPair | RootSet;
export function hasMultipleRoots(root: RootClock): root is RootPair | RootSet {
    return root instanceof RootPair || root instanceof RootSet;
}
export type RevisionReader = () => number;
// This token stays inside the package. Only registered native readers can resolve ancestry.
export const inspectParent = Symbol("inspect source ancestry");
export const inspectGetter = Symbol("inspect native read");
type Parent = RootClock | RevisionReader | null;
type NativeHook = {
    (request: typeof inspectParent): Parent;
    (request: typeof inspectGetter): () => unknown;
};
const hooks = new WeakMap<RevisionReader, NativeHook>();
type MutableSource = PhysicalRoot & { trackGeneration(): void };
const mutableSources = new WeakMap<object, MutableSource>();
type MutableReader = RevisionReader &
    ((request: typeof inspectParent) => PhysicalRoot);

export function registerMutable(store: object, source: MutableSource) {
    mutableSources.set(store, source);
}
export function hasDerivedInput(stores: readonly object[]) {
    return stores.some((store) => !mutableSources.has(store));
}
export function nativeRevision(store: object): RevisionReader | undefined {
    const cached = revisions.get(store);
    if (cached) return cached;
    const source = mutableSources.get(store);
    if (!source) return undefined;
    source.trackGeneration();
    // Keep ancestry on the private reader so public revision calls return only a number.
    const reader = ((request?: typeof inspectParent) =>
        request === inspectParent ? source : source.revision) as MutableReader;
    revisions.set(store, reader);
    return reader;
}
// A computed state over native stores answers ancestry and getter inspection.
export function registerComputed(
    revision: RevisionReader,
    inspect: (request: typeof inspectParent | typeof inspectGetter) => unknown,
) {
    hooks.set(revision, inspect as NativeHook);
}
let resolved: WeakMap<RevisionReader, RootClock | null> | undefined;
function findRoot(initial: RevisionReader): RootClock | null {
    const cache = (resolved ??= new WeakMap());
    let current = initial,
        root: RootClock | null;
    for (;;) {
        const known = cache.get(current);
        if (known !== undefined) {
            root = known;
            break;
        }
        const hook = hooks.get(current);
        const parent = hook
            ? hook(inspectParent)
            : (current as MutableReader)(inspectParent);
        if (typeof parent !== "function") {
            root = parent;
            break;
        }
        current = parent;
    }
    cache.set(initial, root);
    return root;
}
export function hasNativeGetter(store: object, read: () => unknown) {
    const revision = revisions.get(store);
    return (
        revision !== undefined && hooks.get(revision)?.(inspectGetter) === read
    );
}

export function commonRoot(inputs: RevisionReader[]): RootClock | null {
    const first = findRoot(inputs[0]);
    if (!first) return null;
    let second: PhysicalRoot | undefined;
    let roots: PhysicalRoot[] | undefined;
    let seen: Set<PhysicalRoot> | undefined;
    for (let i = 1; i < inputs.length; i++) {
        const root = findRoot(inputs[i]);
        if (root === first || root === second) continue;
        // Keep aggregates terminal. A deeper graph can always poll its direct inputs.
        if (!root || hasMultipleRoots(first) || hasMultipleRoots(root))
            return null;
        if (!second) second = root;
        else {
            if (!roots) {
                roots = Object.setPrototypeOf(
                    [first, second],
                    null,
                ) as PhysicalRoot[];
                seen = new Set();
            }
            if (!seen!.has(root)) {
                seen!.add(root);
                roots[roots.length] = root;
            }
        }
    }
    if (!second) return first;
    // Combining clocks only reduces polling when multiple branches share an origin.
    if ((roots?.length ?? 2) >= inputs.length || hasMultipleRoots(first))
        return null;
    return roots ? new RootSet(roots) : new RootPair(first, second);
}
