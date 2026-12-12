// Shared across stores so that detached computed values can validate their dependencies.
let generation = 0;

// Set once a computed value has a dependency outside the owned stores: such a
// dependency may read any base store, so every commit advances the generation.
// A module variable, not a static field: the build would define a static
// field through a helper call when the module loads.
export let opaqueSources = false;
export function markOpaqueSources() {
    opaqueSources = true;
}

export class UpdateGeneration {
    static get current(): number {
        return generation;
    }

    static increment(): number {
        return ++generation;
    }
}
