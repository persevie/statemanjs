<p align="center">
<img height="60" alt="StatemanJS logo" src="../../assets/stateman-js-logo-full.png">
</p>

# StatemanJS for Vue

A composable that exposes a [StatemanJS](https://github.com/persevie/statemanjs#readme) store as a Vue ref. Requires Vue 3.5.46 or later.

## Installation

```bash
npm i @persevie/statemanjs @persevie/statemanjs-vue
```

## Usage

```html
<script setup>
    import { createState } from "@persevie/statemanjs";
    import { useStatemanjs } from "@persevie/statemanjs-vue";

    const counterState = createState(0);
    const count = useStatemanjs(counterState);

    const increment = () => counterState.set(counterState.get() + 1);
</script>

<template>
    <button @click="increment">Clicked {{ count }} times</button>
</template>
```

`useStatemanjs(source, options?)` returns a shallow ref with the current value of `source` and keeps it up to date. The source is a store, a computed state or a selector. The subscription is released when the component's effect scope stops.

To follow one field, pass a selector:

```js
const quantity = useStatemanjs(cart.createSelector((state) => state.quantity));
```

## Subscription options

The second argument takes the same options as `store.subscribe`: `notifyCondition`, `properties` and `protect`.

```js
const evenCount = useStatemanjs(counterState, {
    notifyCondition: (value) => value % 2 === 0,
});
```

## Server rendering

During server rendering the ref reads the store when the component renders, including after an asynchronous `onServerPrefetch`, and creates no subscription. On the client the composable subscribes as usual.

## Contributing

See [CONTRIBUTING.md](https://github.com/persevie/statemanjs/blob/main/CONTRIBUTING.md).
