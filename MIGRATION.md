# Migrating to StatemanJS 2

Version 2 gives the store ownership of its state. It copies the value you pass in, returns read-only values, and commits the edits of one `update` together. Most 1.x code needs the five changes below.

Update the core and the adapter together:

```bash
npm i @persevie/statemanjs@2 @persevie/statemanjs-react@2
```

## 1. Write through the draft

In 1.x a write to an object you had saved could reach the store. In 2 it cannot: the store works on its own copy.

```ts
const input = { user: { name: "Finn" } };
const store = createState(input);

input.user.name = "Jake"; // 2: the store does not see this

store.update((draft) => {
    draft.user.name = "Jake"; // write here instead
});
```

A draft is valid only inside its `update` call. Using it later throws `TypeError`.

## 2. Keep `update` synchronous

The callback must return without waiting. Do asynchronous work outside it and start another `update` when the result arrives.

```ts
async function load(request: Promise<{ name: string }>) {
    profile.update((draft) => { draft.loading = true; });
    const data = await request;
    profile.update((draft) => {
        draft.name = data.name;
        draft.loading = false;
    });
}
```

`asyncAction` is removed. Use a plain async function like the one above; its errors reach the caller unchanged.

A `set` or `update` on a store from inside its own `update` callback throws `Cannot write during an update`. Write to the draft instead.

## 3. Choose the read you need

`get()` returns a frozen snapshot that never changes afterwards. Code that kept a reference from `get()` and expected it to stay current needs `live()`.

| 1.x | 2 |
| --- | --- |
| `store.get().cart.total` for one field | `store.get("cart", "total")` |
| A saved `store.get().cart` that must follow edits | `store.live().cart` |
| `store.unwrap()` | `store.copy()` |

```ts
const before = store.get(); // stays as it is
const cart = store.live().cart; // follows edits

store.update((draft) => { draft.cart.total = 35; });

before.cart.total; // the old value
cart.total; // 35
```

## 4. Keep resources out of the state

The store accepts primitives, plain objects, arrays, `Map`, `Set`, `Date` and fixed-length `ArrayBuffer` storage with typed arrays or `DataView`. Functions, promises, getters and setters, class instances and shared or resizable buffers are rejected. Keep such resources outside the store and put their identifiers or plain data in the state.

## 5. Remove deleted options

| 1.x | 2 |
| --- | --- |
| `store.asyncAction(fn)` | A plain async function |
| `store.DEBUG` and the `transactionsLen` option | Removed |
| `customComparator`, `defaultComparator` on `createState` | Removed |
| `comparatorOverride`, `customComparatorOverride`, `skipComparison` on `set` and `update` | Removed |

Computed states keep `defaultComparator` and `customComparator`.

## New in 2

These are not required for migration, but they replace common 1.x patterns:

- `store.at(...path)` writes or watches one field without touching the rest of the state.
- `store.updateFields(write => …)` writes several fields atomically.
- `store.sumBy(...path, field)` keeps a total of a numeric field.
- A subscriber may write to the store that is notifying it; the notification of that write follows the current one.

See the [README](README.md) for each of them and the [changelog](CHANGELOG.md) for the complete list.
