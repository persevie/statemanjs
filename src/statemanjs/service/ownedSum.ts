import { hasKnownDenseSlots, OwnedNode } from "../shared/ownedGraph";

const owns = Object.hasOwn;
const ownNames = Object.getOwnPropertyNames;
type Member = { count: number; value: number };
const collection = Symbol();

function fieldValue(row: OwnedNode, key: PropertyKey): unknown {
    return owns(row.data, key) ? row.data[key] : undefined;
}

function counter(value: unknown): value is number {
    return (
        typeof value === "number" && value >= 0 && Number.isSafeInteger(value)
    );
}

/** A read-only reduction over a committed array. Rows may occur more than once. */
export class OwnedSum {
    declare private members:
        | WeakMap<OwnedNode, Member | typeof collection>
        | undefined;
    declare private total: number | undefined;
    declare private exact: boolean;
    declare private readonly key: PropertyKey;

    constructor(key: PropertyKey) {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.members = undefined;
        this.total = undefined;
        this.exact = false;
        this.key = key;
    }

    changed(node?: OwnedNode) {
        const member = node && this.members?.get(node);
        if (!node || member === collection) {
            this.members = undefined;
            return;
        }
        if (!member) return;
        const value = fieldValue(node, this.key);
        if (Object.is(value, member.value)) return;
        if (this.total !== undefined && this.exact && counter(value)) {
            const next =
                this.total - member.value * member.count + value * member.count;
            if (Number.isSafeInteger(next)) {
                member.value = value;
                this.total = next;
                return;
            }
        }
        // Recompute in index order when a delta may round differently from a sum.
        this.total = undefined;
        if (typeof value === "number") member.value = value;
        else this.members = undefined;
    }

    read(array: unknown, tracked: boolean) {
        if (!(array instanceof OwnedNode) || array.kind !== "array")
            throw new TypeError("sumBy requires an array of records");
        const indexed = this.members?.get(array) === collection;
        if (indexed && this.total !== undefined) return this.total;
        const members =
            tracked && !indexed
                ? new WeakMap<OwnedNode, Member | typeof collection>()
                : undefined;
        let total = 0;
        let exact = true;
        // A certified dense backing has exactly the own indices 0..length-1.
        const keys = hasKnownDenseSlots(array.data)
            ? undefined
            : ownNames(array.data);
        const length = keys?.length ?? array.data.length;
        for (let i = 0; i < length; i++) {
            let index = i;
            if (keys) {
                const key = keys[i];
                index = Number(key);
                if (
                    !Number.isInteger(index) ||
                    index < 0 ||
                    index >= array.data.length ||
                    String(index) !== key
                )
                    continue;
            }
            const row: unknown = array.data[index];
            if (!(row instanceof OwnedNode) || row.kind !== "record")
                throw new TypeError("sumBy requires record rows");
            const value = fieldValue(row, this.key);
            if (typeof value !== "number")
                throw new TypeError(
                    "sumBy requires an own numeric field on every row",
                );
            total += value;
            exact &&= counter(value) && Number.isSafeInteger(total);
            if (members) {
                const member = members.get(row);
                if (member && member !== collection) member.count++;
                else members.set(row, { count: 1, value });
            }
        }
        if (members) {
            members.set(array, collection);
            this.members = members;
        }
        if (tracked) {
            this.total = total;
            this.exact = exact;
        }
        return total;
    }
}

export class OwnedSums {
    declare private readonly readers: Set<WeakRef<OwnedSum>>;
    declare private readonly cleanup: FinalizationRegistry<WeakRef<OwnedSum>>;

    constructor() {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.readers = new Set();
        this.cleanup = new FinalizationRegistry((ref) =>
            this.readers.delete(ref),
        );
    }

    add(sum: OwnedSum) {
        const ref = new WeakRef(sum);
        this.readers.add(ref);
        this.cleanup.register(sum, ref);
    }

    changed(node?: OwnedNode) {
        for (const ref of this.readers) {
            const reader = ref.deref();
            if (reader) reader.changed(node);
            else this.readers.delete(ref);
        }
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(OwnedSum.prototype, null);
Object.setPrototypeOf(OwnedSums.prototype, null);
