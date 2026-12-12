import { isFrozenOwnedData, type OwnedNode } from "../shared/ownedGraph";

// One scalar value replacing another in an existing own data slot of a record
// or array. The commit writes it in place like an
// address write, unless a published snapshot has frozen the backing.
export class OwnedFieldEdit {
    constructor(
        readonly node: OwnedNode,
        readonly key: string | symbol,
        private readonly value: unknown,
    ) {}

    touches(key: PropertyKey) {
        return key === this.key;
    }

    canApplyInPlace() {
        return !isFrozenOwnedData(this.node.data);
    }

    apply(target: Record<PropertyKey, unknown>) {
        // The slot is an own writable data property of every backing copy.
        target[this.key] = this.value;
    }
}
Object.setPrototypeOf(OwnedFieldEdit.prototype, null);
