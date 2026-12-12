import {
    customRef,
    getCurrentInstance,
    getCurrentScope,
    inject,
    ssrContextKey,
    onScopeDispose,
    ShallowRef,
    shallowRef,
    triggerRef,
} from "vue";
import type {
    StateSource,
    SubscriptionOptions,
} from "../statemanjs/shared/entities";

// A server component can read again after async prefetch. Its lifetime does
// not include a client unmount, so a shared store must never retain a listener.
function serverRef<T>(source: StateSource<T>): ShallowRef<T> {
    let local: { value: T; observed: T; revision?: number } | undefined;
    return customRef<T>((track, trigger) => ({
        get() {
            track();
            const current = source.get();
            if (
                local &&
                Object.is(local.observed, current) &&
                local.revision === source.getRevision?.()
            )
                return local.value;
            local = undefined;
            return current;
        },
        set(value) {
            local = {
                value,
                observed: source.get(),
                revision: source.getRevision?.(),
            };
            trigger();
        },
    }));
}

/**
 * Make the vue component observe the statemanjs.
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
): ShallowRef<T> {
    if (getCurrentInstance() && inject(ssrContextKey, null))
        return serverRef(statemanjs);

    const state = shallowRef();
    state.value = statemanjs.get();

    if (getCurrentScope()) {
        const unsubscribe = statemanjs.subscribe((value) => {
            if (Object.is(state.value, value)) triggerRef(state);
            else state.value = value;
        }, subscriptionOptions);

        onScopeDispose(unsubscribe);
    }

    return state;
}

export { useStatemanjs };
