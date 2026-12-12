import type { OwnedNode } from "../shared/ownedGraph";

const removed = Symbol();
const keysOf = Reflect.ownKeys;
const define = Object.defineProperty;
const create = Object.create;
const owns = Object.hasOwn;
const extensible = Object.isExtensible;

// Only distinct structural edits are queued. Reusing a key can change its
// position or its enumerability and is handled by the ordinary draft.
export class OwnedRecordEdits {
    declare private readonly edits: Record<PropertyKey, unknown>;

    // The prototype is null: the plain assignment cannot reach a setter.
    constructor(readonly node: OwnedNode) {
        this.edits = create(null);
    }

    keys() {
        return keysOf(this.edits);
    }

    touches(key: PropertyKey) {
        return owns(this.edits, key);
    }

    add(key: PropertyKey, value: unknown) {
        this.edits[key] = value;
    }

    remove(key: PropertyKey) {
        this.edits[key] = removed;
    }

    canApplyInPlace() {
        // Frozen historical backings and sealed scalar records need a copy.
        return extensible(this.node.data);
    }

    apply(target: Record<PropertyKey, unknown>) {
        const keys = keysOf(this.edits);
        // Installing new fields can fail. The old keys keep their positions
        // until every addition succeeds. All queued deletions are configurable.
        let index = 0;
        try {
            for (; index < keys.length; index++) {
                const key = keys[index];
                const value = this.edits[key];
                if (value !== removed)
                    define(target, key, {
                        __proto__: null,
                        value,
                        enumerable: true,
                        writable: true,
                        configurable: true,
                    } as PropertyDescriptor);
            }
        } catch (error) {
            while (index > 0) {
                const key = keys[--index];
                if (this.edits[key] !== removed) delete target[key];
            }
            throw error;
        }
        for (index = 0; index < keys.length; index++) {
            const key = keys[index];
            if (this.edits[key] === removed) delete target[key];
        }
    }
}
Object.setPrototypeOf(OwnedRecordEdits.prototype, null);
