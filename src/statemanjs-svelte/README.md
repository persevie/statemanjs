<p align="center">
<img height="60" alt="StatemanJS logo" src="../../assets/stateman-js-logo-full.png">
</p>

# StatemanJS for Svelte

A function that exposes a [StatemanJS](https://github.com/persevie/statemanjs#readme) store as a Svelte readable store. It implements the store contract and has no dependency on Svelte.

## Installation

```bash
npm i @persevie/statemanjs @persevie/statemanjs-svelte
```

## Usage

```ts
// counter.ts
import { createState } from "@persevie/statemanjs";
import { asSvelteStore } from "@persevie/statemanjs-svelte";

export const counterState = createState(0);
export const count = asSvelteStore(counterState);
```

```svelte
<script>
    import { count, counterState } from "./counter";
</script>

<button on:click={() => counterState.set(counterState.get() + 1)}>
    Clicked {$count} times
</button>
```

`asSvelteStore(source)` accepts a state or a computed state, including a selector:

```ts
const quantity = asSvelteStore(cart.createSelector((state) => state.quantity));
```

## Delivery

`subscribe(run)` calls `run` with the current value at once, then on every published change, and returns the unsubscribe function. A store without `batch` publishes synchronously; a batched state or computed state, and every state derived from one, publishes once per microtask with its latest value. If the first call of `run` throws, the subscription is removed before the error propagates.

## Contributing

See [CONTRIBUTING.md](https://github.com/persevie/statemanjs/blob/main/CONTRIBUTING.md).
