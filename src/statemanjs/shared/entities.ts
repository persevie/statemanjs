/**
 * A callback function that will be called every time the state changes.
 * Can take the updated state as an argument.
 */
export type SubscriptionCb<T> = (newState: T) => void;

/**
 * A callback function for unsubscribing.
 */
export type UnsubscribeCb = () => void;

type Thenable = { then: (...args: never[]) => unknown };

/** Synchronous callbacks may return a value, but never a thenable. */
export type SyncCallback<Input, Result> = (
    input: Input,
) => Result & (Extract<Result, Thenable> extends never ? unknown : never);

/**
 * It may contain additional information about the subscriber,
 * as well as a condition for notification, a mark that the subscriber is protected and properties to watch.
 */
export type SubscriptionOptions<T> = {
    notifyCondition?: (state: T) => boolean;
    protect?: boolean;
    properties?: Array<string>;
};

/** The capabilities required by UI adapters. */
export interface StateSource<T> {
    get(): T;
    getRevision?(): number;
    subscribe(
        callback: SubscriptionCb<T>,
        options?: SubscriptionOptions<T>,
    ): UnsubscribeCb;
}

export type CustomComparator<T> = (a: T, b: T) => boolean;

export type DefaultComparator = "none" | "ref" | "shallow" | "custom";

export type StateOptions = { batch?: boolean };

export type ComputedOptions<T> = StateOptions & {
    customComparator?: CustomComparator<T>;
    defaultComparator?: DefaultComparator;
};

export type StatemanjsComputedServiceOptions<T, Source> = ComputedOptions<T> &
    SubscriptionOptions<Source>;
