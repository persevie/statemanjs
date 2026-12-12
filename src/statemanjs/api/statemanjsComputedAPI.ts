import {
    SubscriptionCb,
    SubscriptionOptions,
    UnsubscribeCb,
} from "../shared/entities";
import type { StateView } from "./stateView";

export interface StatemanjsComputedAPI<T> {
    /** Read the protected result. */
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

    /** Copy the current result into independent, writable data. */
    copy(): T;
}
