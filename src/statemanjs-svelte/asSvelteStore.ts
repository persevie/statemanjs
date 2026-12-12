import type {
    StateView,
    StatemanjsAPI,
    StatemanjsComputedAPI,
} from "@persevie/statemanjs";

/** The readable-store contract Svelte uses for `$store` syntax. */
export type SvelteReadable<T> = {
    subscribe(run: (value: T) => void): () => void;
};

/**
 * Expose a state or a computed state as a Svelte readable store.
 * `run` receives the current value at once, then every published change.
 * A batched store publishes once per microtask with its latest value.
 *
 * @param store State or computed state to observe.
 * @returns Readable store.
 */
export function asSvelteStore<T>(
    store: StatemanjsAPI<T> | StatemanjsComputedAPI<T>,
): SvelteReadable<StateView<T>> {
    return {
        subscribe(run) {
            const stop = store.subscribe(run);
            try {
                run(store.get());
            } catch (error) {
                // A store whose first value failed must not keep the listener.
                stop();
                throw error;
            }
            return stop;
        },
    };
}
