/* eslint-disable @typescript-eslint/no-explicit-any */
import { applyFunction, callFunction, uncurry } from "./nativeCalls";

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
export const typedAt = typedArrayPrototype.at;
const typedAtOf = uncurry(typedAt);
const typedLength = uncurry(
    Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")!.get!,
);
const typedTag = uncurry(
    Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!
        .get!,
);
export function isTypedArray(view: ArrayBufferView) {
    return typedTag(view) !== undefined;
}
const typedValues = uncurry(typedArrayPrototype.values);
export const typedCallbacks = new Map<(...args: any[]) => any, string>();
for (const name of [
    "every",
    "some",
    "find",
    "findIndex",
    "findLast",
    "findLastIndex",
    "forEach",
    "map",
    "filter",
    "reduce",
    "reduceRight",
]) {
    const method = typedArrayPrototype[name];
    if (method) typedCallbacks.set(method, String(name));
}

export function visitTypedArray(
    target: any,
    view: any,
    name: string,
    args: any[],
) {
    const length = typedLength(target);
    // The length getter returns zero for detached and out-of-bounds views as well.
    if (length === 0) typedValues(target);
    const callback = args[0];
    if (typeof callback !== "function")
        throw new TypeError("Expected typed array callback");
    const last =
        name === "findLast" ||
        name === "findLastIndex" ||
        name === "reduceRight";
    const step = last ? -1 : 1;
    let index = last ? length - 1 : 0;
    const end = last ? -1 : length;
    if (name === "reduce" || name === "reduceRight") {
        let acc = args[1];
        if (args.length < 2) {
            if (!length)
                throw new TypeError(
                    "Reduce of empty typed array with no initial value",
                );
            acc = target[index];
            index += step;
        }
        if (last) {
            for (; index >= 0; index--)
                acc = callback(acc, target[index], index, view);
        } else {
            for (; index < length; index++)
                acc = callback(acc, target[index], index, view);
        }
        return acc;
    }
    const thisArg = args[1];
    const call =
        thisArg === undefined
            ? callback
            : (value: unknown, index: number, view: unknown) =>
                  callFunction(callback, thisArg, value, index, view);
    if (name === "forEach") {
        for (; index !== end; index += step) call(target[index], index, view);
        return;
    }
    if (name === "every") {
        for (; index !== end; index += step)
            if (!call(target[index], index, view)) return false;
        return true;
    }
    if (name === "some") {
        for (; index !== end; index += step)
            if (call(target[index], index, view)) return true;
        return false;
    }
    const findIndex = name === "findIndex" || name === "findLastIndex";
    for (; index !== end; index += step) {
        const value = target[index];
        if (call(value, index, view)) return findIndex ? index : value;
    }
    return findIndex ? -1 : undefined;
}

// A foreign intrinsic need not have the same identity as a local one. Overrides may
// call their callback with a different signature, so substitute only the backing view.
export function callForeignVisitor(
    method: any,
    target: any,
    view: any,
    args: any[],
) {
    const callback = args[0];
    if (typeof callback === "function") {
        args[0] = function (this: unknown, ...values: any[]) {
            for (let i = 0; i < values.length; i++)
                if (values[i] === target) values[i] = view;
            return applyFunction(
                callback,
                this === target ? view : this,
                values,
            );
        };
    }
    return applyFunction(method, target, args);
}

export function bindTypedAt(target: any) {
    return (index?: unknown) => {
        if (typeof index === "number") {
            const offset = Math.trunc(index) || 0;
            const position = offset < 0 ? typedLength(target) + offset : offset;
            const value = target[position];
            if (value !== undefined) return value;
        }
        // Native at validates the buffer before coercing a non-numeric argument.
        return typedAtOf(target, index);
    };
}

// A frame only lives while a synchronous typed-array callback can reuse it.
export class TypedReadFrame {
    private target?: object;
    private readProperty?: (this: unknown) => unknown;
    reader?: (index?: unknown) => unknown;
    accepts(target: object) {
        return this.target === undefined || this.target === target;
    }
    lookup(target: object, receiver: unknown) {
        if (this.target === undefined) {
            this.target = target;
            return Reflect.get(target, "at", receiver);
        }
        // super performs a fresh, fixed-name lookup with the caller's actual receiver.
        if (!this.readProperty) {
            this.readProperty = {
                __proto__: target,
                read() {
                    return super.at;
                },
            }.read;
        }
        return callFunction(this.readProperty, receiver);
    }
}
