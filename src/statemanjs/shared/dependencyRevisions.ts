import type { RevisionReader } from "./graphSource";
import { UpdateGeneration } from "./updateGeneration";

function trackRevisions(inputs: RevisionReader[]): RevisionReader {
    let generation = -1,
        revision = 0,
        checking = false;
    const observed = inputs.map(() => -1);
    let changed = false;
    return () => {
        const current = UpdateGeneration.current;
        if (generation === current) return revision;
        if (checking)
            throw new Error("Circular dependency detected in computed state.");
        checking = true;
        try {
            for (let i = 0; i < inputs.length; i++) {
                const read = inputs[i];
                const version = read();
                if (observed[i] !== version) {
                    observed[i] = version;
                    changed = true;
                }
            }
            if (changed) {
                changed = false;
                revision++;
            }
            // A reader can change another source. Certify only the generation on entry.
            generation = current;
            return revision;
        } finally {
            checking = false;
        }
    };
}

let lastInputs: WeakMap<RevisionReader, WeakRef<RevisionReader[]>> | undefined;
let sharedInputs: WeakMap<RevisionReader[], RevisionReader[]> | undefined;

/** Share polling only after encountering the same native inputs in the same order. */
export function shareRepeated(inputs: RevisionReader[]): RevisionReader[] {
    if (typeof WeakRef === "undefined") return inputs;
    const hints = (lastInputs ??= new WeakMap());
    const first = inputs[0];
    const previous = hints.get(first)?.deref();
    if (
        !previous ||
        previous.length !== inputs.length ||
        !inputs.every((read, i) => read === previous[i])
    ) {
        hints.set(first, new WeakRef(inputs));
        return inputs;
    }

    const shared = sharedInputs?.get(previous);
    if (shared) return shared;
    // The private snapshot holds the whole vector. Only live consumers keep it alive.
    const group = [trackRevisions(previous)];
    (sharedInputs ??= new WeakMap()).set(previous, group);
    return group;
}
