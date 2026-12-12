import { useCallback, useMemo, useSyncExternalStore } from "react";
import type {
    StateSource,
    SubscriptionOptions,
} from "../statemanjs/shared/entities";

const defaultOptions = {};

function observe<T>(store: StateSource<T>) {
    let version = 0;
    let mounted = false;
    return {
        snapshot: () => store.getRevision?.() ?? version,
        subscribe(notify: () => void, options: SubscriptionOptions<T>) {
            const stop = store.subscribe(() => {
                version++;
                notify();
            }, options);
            if (!mounted) {
                mounted = true;
                version++;
            }
            return stop;
        },
    };
}

/** Subscribe through React's commit-time snapshot check, including in-place edits. */
export function useStatemanjs<T>(
    store: StateSource<T>,
    options: SubscriptionOptions<T> = defaultOptions,
): T {
    // Older stores have no revision. Take a fresh observation after mounting and
    // advance it on notifications so same-reference objects can still render.
    const observation = useMemo(() => observe(store), [store]);
    const subscribe = useCallback(
        (notify: () => void) => observation.subscribe(notify, options),
        [observation, options],
    );
    useSyncExternalStore(subscribe, observation.snapshot, observation.snapshot);
    return store.get();
}
