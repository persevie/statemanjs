import { uncurry } from "../shared/nativeCalls";

type Collection = Map<unknown, unknown> | Set<unknown>;
type Change = {
    key: unknown;
    value: unknown;
    deleted: boolean;
    previous?: Change;
};

// Bound both historical lookup and the number of edits retained after the
// last snapshot. Never retain the current live backing in a version.
const maxChanges = 32;
const versions = new WeakMap<Collection, CollectionVersion>();
const lookup = versions.get.bind(versions);
const store = versions.set.bind(versions);
const forget = versions.delete.bind(versions);
const NativeMap = Map;
const NativeSet = Set;
const mapGet = uncurry(Map.prototype.get);
const mapHas = uncurry(Map.prototype.has);
const setHas = uncurry(Set.prototype.has);
const mapSet = uncurry(Map.prototype.set);
const mapDelete = uncurry(Map.prototype.delete);
const setAdd = uncurry(Set.prototype.add);
const setDelete = uncurry(Set.prototype.delete);
const visitMap = uncurry(Map.prototype.forEach);
const visitSet = uncurry(Set.prototype.forEach);
const mapSize = uncurry(
    Object.getOwnPropertyDescriptor(Map.prototype, "size")!.get!,
);
const setSize = uncurry(
    Object.getOwnPropertyDescriptor(Set.prototype, "size")!.get!,
);

function replay(target: Collection, change: Change, map: boolean) {
    if (change.previous) replay(target, change.previous, map);
    if (map) {
        if (change.deleted) mapDelete(target, change.key);
        else mapSet(target, change.key, change.value);
    } else if (change.deleted) setDelete(target, change.key);
    else setAdd(target, change.key);
}

export class CollectionVersion {
    declare private copy: Collection | undefined;

    constructor(
        readonly base: Collection,
        readonly size: number,
        readonly map: boolean,
        readonly depth = 0,
        readonly change?: Change,
    ) {
        // A plain assignment: the prototype is null.
        this.copy = undefined;
    }

    read(key: unknown, membership: boolean) {
        for (let item = this.change; item; item = item.previous) {
            // Native Map/Set use SameValueZero, including NaN and signed zero.
            if (item.key === key || (item.key !== item.key && key !== key))
                return membership
                    ? !item.deleted
                    : item.deleted
                      ? undefined
                      : item.value;
        }
        return this.map
            ? membership
                ? mapHas(this.base, key)
                : mapGet(this.base, key)
            : setHas(this.base, key);
    }

    materialize(): Collection {
        if (!this.change) return this.base;
        if (this.copy) return this.copy;
        const source = this.base;
        let result: Collection;
        if (this.map) {
            const map = new NativeMap();
            visitMap(source, (value: unknown, key: unknown) =>
                mapSet(map, key, value),
            );
            result = map;
        } else {
            const set = new NativeSet();
            visitSet(source, (value: unknown) => setAdd(set, value));
            result = set;
        }
        replay(result, this.change, this.map);
        return (this.copy = result);
    }
}
Object.setPrototypeOf(CollectionVersion.prototype, null);

export function rememberCollection(
    data: Collection,
    snapshot: Collection,
    map: boolean,
) {
    // Small collections are cheaper to copy than to search through a full log.
    const size = map ? mapSize(snapshot) : setSize(snapshot);
    if (size > maxChanges)
        store(data, new CollectionVersion(snapshot, size, map));
}

export function collectionVersion(data: Collection) {
    return lookup(data);
}

export function recordCollectionEdit(
    data: Collection,
    key: unknown,
    value: unknown,
    deleted: boolean,
) {
    const prior = lookup(data);
    if (!prior) return;
    if (prior.depth === maxChanges) {
        forget(data);
        return;
    }
    const size = prior.map ? mapSize(data) : setSize(data);
    store(
        data,
        new CollectionVersion(prior.base, size, prior.map, prior.depth + 1, {
            key,
            value,
            deleted,
            previous: prior.change,
        }),
    );
}
