/* eslint-disable @typescript-eslint/no-explicit-any -- wrappers keep the native signatures. */
// The application may replace `Function.prototype.call`,
// `apply`, `bind` or `Reflect.apply` after this module loads. Everything here is taken
// once at load. A bound function keeps its target in an internal slot and never reads
// `Function.prototype` when called, so private arguments reach only the native methods.
const { bind, call } = Function.prototype;

/** `uncurry(method)(receiver, ...args)` is `method.call(receiver, ...args)`. */
export const uncurry = bind.bind(call) as <T, A extends any[], R>(
    method: (this: T, ...args: A) => R,
) => (receiver: T, ...args: A) => R;

/** `callFunction(fn, receiver, ...args)` is `fn.call(receiver, ...args)`. */
export const callFunction = uncurry(call) as (
    fn: (...args: any[]) => any,
    receiver: unknown,
    ...args: any[]
) => any;

/** `bindFunction(fn, receiver)` is `fn.bind(receiver)`. */
export const bindFunction = uncurry(bind) as <
    F extends (...args: any[]) => any,
>(
    fn: F,
    receiver: unknown,
) => OmitThisParameter<F>;

/** The `Reflect.apply` of load time, for a variable method or argument list. */
export const applyFunction = Reflect.apply;
