import type { OwnedNode } from "../shared/ownedGraph";

const projected = new WeakSet<object>();
const remember = WeakSet.prototype.add.bind(projected);
const retained = WeakSet.prototype.has.bind(projected);
const define = Object.defineProperty;

// Historical projection may index a source array by its backing identity.
export function observeSnapshotArray(backing: object) {
    remember(backing);
}

export class OwnedArrayAppend {
    constructor(
        readonly node: OwnedNode,
        readonly index: number,
        private readonly value: unknown,
    ) {}

    canApplyInPlace() {
        return !retained(this.node.data);
    }

    apply(target: unknown[]) {
        // The acquired value is installed as an own slot even with inherited setters.
        define(target, this.index, {
            __proto__: null,
            value: this.value,
            enumerable: true,
            configurable: true,
            writable: true,
        } as PropertyDescriptor);
    }
}
Object.setPrototypeOf(OwnedArrayAppend.prototype, null);
