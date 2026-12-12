<p align="center">
<img height="60" alt="StatemanJS logo" src="../../assets/stateman-js-logo-full.png">
</p>

# StatemanJS for Solid

A function that exposes a [StatemanJS](https://github.com/persevie/statemanjs#readme) store as a Solid accessor. Requires Solid 1.9.20 or later.

## Installation

```bash
npm i @persevie/statemanjs @persevie/statemanjs-solid
```

## Usage

```tsx
import { createState } from "@persevie/statemanjs";
import { useStatemanjs } from "@persevie/statemanjs-solid";

const counterState = createState(0);

function Counter() {
    const count = useStatemanjs(counterState);

    return (
        <button onClick={() => counterState.set(counterState.get() + 1)}>
            Clicked {count()} times
        </button>
    );
}
```

`useStatemanjs(source, options?)` returns an accessor with the current value of `source` and keeps it up to date. The source is a store, a computed state or a selector. The subscription is released when the owner is disposed. On the server the accessor reads the store and creates no subscription.

To follow one field, pass a selector:

```ts
const quantity = useStatemanjs(cart.createSelector((state) => state.quantity));
```

## Subscription options

The second argument takes the same options as `store.subscribe`: `notifyCondition`, `properties` and `protect`.

```tsx
const evenCount = useStatemanjs(counterState, {
    notifyCondition: (value) => value % 2 === 0,
});
```

## Contributing

See [CONTRIBUTING.md](https://github.com/persevie/statemanjs/blob/main/CONTRIBUTING.md).
