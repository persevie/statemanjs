import { callFunction } from "./nativeCalls";

// A used cleanup token can live longer than its subscription or even its store.
export function unsubscribeOnce<Source extends object, Entry extends object>(
    source: Source | undefined,
    entry: Entry | undefined,
    remove: (this: Source, entry: Entry) => void,
) {
    return () => {
        if (!source || !entry) return;
        const owner = source;
        const subscription = entry;
        source = undefined;
        entry = undefined;
        callFunction(remove, owner, subscription);
    };
}
