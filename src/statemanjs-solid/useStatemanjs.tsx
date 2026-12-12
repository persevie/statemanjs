import { createSignal, onCleanup, getOwner, Accessor } from "solid-js";
import { isServer } from "solid-js/web";
import type {
    StateSource,
    SubscriptionOptions,
} from "../statemanjs/shared/entities";

/**
 * Make the solid component observe the statemanjs.
 * In the options, you can specify information about the observer,
 * as well as specify the condition under which the observer will be notified.
 *
 * @param statemanjs Statemanjs to observe.
 * @param subscriptionOptions Additional information and notification condition.
 * @returns Reactive state.
 */
function useStatemanjs<T>(
    statemanjs: StateSource<T>,
    subscriptionOptions: SubscriptionOptions<T> = {},
): Accessor<T> {
    const [solidedState, setSolidedState] = createSignal(statemanjs.get(), {
        equals: false,
    });

    if (!isServer && getOwner()) {
        const stop = statemanjs.subscribe((value) => {
            setSolidedState(() => value);
        }, subscriptionOptions);
        onCleanup(stop);
    }

    return solidedState;
}

export { useStatemanjs };
