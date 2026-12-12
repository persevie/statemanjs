import { indexedViewOf, type OwnedNode } from "../shared/ownedGraph";
import { applyFunction, uncurry } from "../shared/nativeCalls";

// A native read can be promoted to a persistent observation by a reentrant
// iterator or snapshot. Only the outer read releases a still-temporary mark.
const observed = new WeakMap<ArrayBuffer, "temporary" | "persistent">();
const mark = WeakMap.prototype.set.bind(observed);
const observation = WeakMap.prototype.get.bind(observed);
const release = WeakMap.prototype.delete.bind(observed);
const isObserved = WeakMap.prototype.has.bind(observed);
const Bytes = Uint8Array;
const Storage = ArrayBuffer;
const Doubles = Float64Array;
const setBytes = uncurry(Uint8Array.prototype.set);
const sameValue = Object.is;
const byteLength = uncurry(
    Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(Uint8Array.prototype),
        "byteLength",
    )!.get!,
);

export function observeBuffer(buffer: ArrayBuffer) {
    mark(buffer, "persistent");
}

export function withObservedBuffer<T>(buffer: ArrayBuffer, read: () => T): T {
    if (isObserved(buffer)) return read();
    mark(buffer, "temporary");
    try {
        return read();
    } finally {
        if (observation(buffer) === "temporary") release(buffer);
    }
}

// Fields are declared and assigned in every constructor branch: the prototype
// is null, so plain assignments cannot reach a setter, and the shape is fixed.
export class OwnedByteEdit {
    declare readonly node: OwnedNode;
    declare private readonly offset: number;
    declare private readonly width: number;
    declare private readonly bytes: Uint8Array | undefined;
    declare private readonly doubles: Float64Array | undefined;
    declare private readonly number: number | undefined;
    declare readonly changed: boolean;
    declare private readonly index: number;

    constructor(
        view: OwnedNode,
        native: ArrayBufferView,
        index: number,
        before: unknown,
        value: number | bigint,
    ) {
        const layout = view.bytes!;
        this.node = layout.buffer;
        this.index = index;
        if (
            layout.construct === Doubles &&
            typeof value === "number" &&
            value === value
        ) {
            // JS numbers already have the Float64 representation. Keep the
            // primitive staged; touching the private native view waits for commit.
            this.width = 8;
            this.bytes = undefined;
            this.doubles = native as Float64Array;
            this.number = value;
            this.changed = !sameValue(before, value);
        } else {
            const scratch = new Storage(8);
            const element = new layout.construct(scratch, 0, 1);
            element[0] = value;
            this.width = byteLength(element);
            this.bytes = new Bytes(scratch, 0, this.width);
            this.doubles = undefined;
            this.number = undefined;
            this.changed = !sameValue(before, element[0]);
        }
        this.offset = layout.offset + index * this.width;
    }

    canApplyInPlace() {
        return !isObserved(this.node.data);
    }

    apply(buffer: ArrayBuffer) {
        if (this.doubles) {
            if (buffer === this.node.data)
                this.doubles[this.index] = this.number!;
            else new Doubles(buffer, this.offset, 1)[0] = this.number!;
        } else {
            setBytes(new Bytes(buffer, this.offset, this.width), this.bytes!);
        }
        if (buffer === this.node.data)
            indexedViewOf(this.node)?.changed(this.offset, this.width);
    }
}
Object.setPrototypeOf(OwnedByteEdit.prototype, null);

export type DataSetter = {
    method: (...args: unknown[]) => unknown;
    width: number;
};
const dataSetters = new Map<string, DataSetter>();
const dataReaders = new Map<string, DataSetter["method"]>();
for (const [name, descriptor] of Object.entries(
    Object.getOwnPropertyDescriptors(DataView.prototype),
)) {
    const field =
        /^(get|set)(?:Uint|Int|Float|BigUint|BigInt)(8|16|32|64)$/.exec(name);
    if (!field || typeof descriptor.value !== "function") continue;
    if (field[1] === "get") dataReaders.set(name, descriptor.value);
    else
        dataSetters.set(name, {
            method: descriptor.value,
            width: Number(field[2]) / 8,
        });
}
export const dataViewSetter = dataSetters.get.bind(dataSetters);
export const dataViewReader = dataReaders.get.bind(dataReaders);
const NativeDataView = DataView;

export class OwnedDataViewEdit {
    declare readonly node: OwnedNode;
    declare readonly changed: boolean;
    declare private readonly offset: number;
    declare private readonly bytes: Uint8Array;
    declare private readonly width: number;

    constructor(
        view: OwnedNode,
        setter: DataSetter,
        index: number,
        value: number | bigint,
        littleEndian: boolean | undefined,
    ) {
        const layout = view.bytes!;
        this.node = layout.buffer;
        this.offset = layout.offset + index;
        this.width = setter.width;
        const scratch = new Storage(setter.width);
        applyFunction(setter.method, new NativeDataView(scratch), [
            0,
            value,
            littleEndian,
        ]);
        this.bytes = new Bytes(scratch);
        const prior = new Bytes(this.node.data, this.offset, setter.width);
        this.changed = false;
        for (let i = 0; i < setter.width; i++) {
            if (prior[i] !== this.bytes[i]) {
                this.changed = true;
                break;
            }
        }
    }

    canApplyInPlace() {
        return !isObserved(this.node.data);
    }

    apply(buffer: ArrayBuffer) {
        setBytes(new Bytes(buffer, this.offset, this.width), this.bytes);
        if (buffer === this.node.data)
            indexedViewOf(this.node)?.changed(this.offset, this.width);
    }
}
Object.setPrototypeOf(OwnedDataViewEdit.prototype, null);
