import {
    SubscriptionCb,
    SubscriptionOptions,
    UnsubscribeCb,
    SyncCallback,
} from "../shared/entities";
import { StatemanjsComputedAPI } from "./statemanjsComputedAPI";
import type { StateView } from "./stateView";

/**
 * Public API.
 */
export interface StatemanjsAPI<T> {
    /**
     * Accepts a new state and compares it with the current one.
     * Nothing will happen if the passed value is equal to the current one.
     * A call made while this state notifies its subscribers commits at once;
     * its subscribers are notified after the current delivery.
     * @param newState New state.
     * @returns Status of operation.
     */
    set(newState: T | StateView<T>): boolean;

    /** Read the protected committed version. */
    get(): StateView<T>;

    /** Monotonic version for external-store consumers, including in-place writes. */
    getRevision?(): number;

    /**
     * The method of subscribing to the status change.
     * Accepts a callback function (subscription callback),
     * which will be called at each update, and a subscription options object.
     * In the options, you can specify information about the subscription,
     * as well as specify the condition under which the subscriber will be notified
     * and mark the subscriber as protected. All subscribers are unprotected by default.
     * Protected subscribers can only be unsubscribed using the unsubscribe method returned by this method.
     * Returns the unsubscribe callback function.
     *
     * @param subscriptionCb A function that runs on every update.
     * @param subscriptionOptions Additional information and notification condition.
     * @returns Unsubscribe callback function.
     */
    subscribe(
        subscriptionCb: SubscriptionCb<StateView<T>>,
        subscriptionOptions?: SubscriptionOptions<StateView<T>>,
    ): UnsubscribeCb;

    /** Remove all unprotected subscribers */
    unsubscribeAll(): void;

    /**
     * Returns count of all active subscribers.
     * @returns number.
     */
    getActiveSubscribersCount(): number;

    /**
     * Commit the changes from a synchronous draft callback. A call made while
     * this state notifies its subscribers commits at once; its subscribers are
     * notified after the current delivery. Writing to this state inside the
     * callback throws.
     */
    update<Result>(updateCb: SyncCallback<T, Result>): boolean;

    /** Copy the current state into independent, writable data. */
    copy(): T;

    /**
     * Create a computed state for a state property.
     * @param selectorFn A function that returns a value of a state property.
     * @returns A computed state.
     */
    createSelector<E>(
        selectorFn: (state: StateView<T>) => E,
        subscriptionOptions?: SubscriptionOptions<StateView<T>>,
    ): StatemanjsComputedAPI<E>;
}
