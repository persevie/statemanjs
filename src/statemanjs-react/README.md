<p align="center">
<img height="60" alt="StatemanJS logo" src="../../assets/stateman-js-logo-full.png">
</p>

# StatemanJS for React

A hook that makes a function component re-render when a [StatemanJS](https://github.com/persevie/statemanjs#readme) store changes. Works with React 18 and 19.

## Installation

```bash
npm i @persevie/statemanjs @persevie/statemanjs-react
```

## Usage

```jsx
import { createState } from "@persevie/statemanjs";
import { useStatemanjs } from "@persevie/statemanjs-react";

const counterState = createState(0);

function Counter() {
    const count = useStatemanjs(counterState);

    return (
        <button onClick={() => counterState.set(count + 1)}>
            Clicked {count} times
        </button>
    );
}
```

`useStatemanjs(source, options?)` returns the current value of `source` and subscribes the component to it. The source is a store, a computed state or a selector.

## Observe one field

Create a selector for the field and keep it stable across renders. The component then re-renders only when that field changes.

```tsx
import { useMemo } from "react";
import type { OwnedStateAPI } from "@persevie/statemanjs";
import { useStatemanjs } from "@persevie/statemanjs-react";

type Cart = { quantity: number };

function Quantity({ cart }: { cart: OwnedStateAPI<Cart> }) {
    const quantity = useMemo(
        () => cart.createSelector((state) => state.quantity),
        [cart],
    );
    const value = useStatemanjs(quantity);
    return <span>{value}</span>;
}
```

## Subscription options

The second argument takes the same options as `store.subscribe`: `notifyCondition`, `properties` and `protect`. Keep the options object stable, for example as a module constant or with `useMemo`; a new object on every render makes the hook subscribe again.

```jsx
const evenOnly = { notifyCondition: (value) => value % 2 === 0 };

function EvenCounter() {
    const count = useStatemanjs(counterState, evenOnly);
    return <p>{count}</p>;
}
```

## Contributing

See [CONTRIBUTING.md](https://github.com/persevie/statemanjs/blob/main/CONTRIBUTING.md).
