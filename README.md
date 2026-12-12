<p align="center">
<img height="60" alt="StatemanJS logo" src="./assets/stateman-js-logo-full.png">
</p>

[![codecov](https://codecov.io/gh/persevie/statemanjs/branch/main/graph/badge.svg?token=5NICXEETTY)](https://codecov.io/gh/persevie/statemanjs)
[![npm version](https://img.shields.io/npm/v/@persevie/statemanjs)](https://www.npmjs.com/package/@persevie/statemanjs)
[![npm downloads](https://img.shields.io/npm/dm/@persevie/statemanjs)](https://www.npmjs.com/package/@persevie/statemanjs)
[![bundle size](https://img.shields.io/bundlephobia/minzip/@persevie/statemanjs)](https://bundlephobia.com/result?p=@persevie/statemanjs)
[![license](https://img.shields.io/npm/l/@persevie/statemanjs)](https://github.com/persevie/statemanjs/blob/main/LICENSE)

# StatemanJS

A framework-agnostic state manager that protects your data. Outside code cannot change the state, an update either happens completely or not at all, and it stays fast on large collections. The API is `get`, `set`, `update` and `subscribe`: no actions, no reducers, no dependencies.

```ts
import { createState } from "@persevie/statemanjs";

const account = createState({ balance: 100, history: [] as string[] });

account.subscribe((state) => console.log(state.balance));

try {
    account.update((draft) => {
        draft.balance -= 150;
        draft.history.push("withdraw 150");
        if (draft.balance < 0) throw new Error("Insufficient funds");
    });
} catch {
    account.get().balance; // 100: nothing was applied, nobody was notified
}

account.get().balance = 0; // TypeError: reads are protected
```

- **The only one of seven tested libraries that passes every integrity check**: input is copied, reads are protected, failed updates leave no trace, typed arrays included. [See the table](#what-statemanjs-guarantees)
- **Fast where state gets large.** On collections of thousands of records it is 20 to 470 times faster than the median of the other six libraries, and faster than Redux Toolkit in about 70% of all measured profiles. [See the numbers](#performance)
- **A million-row table with 13 ns edits.** [Tables](#tables) store data in columns; an edit costs the same at a thousand rows and at a million.
- **Nothing else to install or learn.** Four methods, zero dependencies, no framework required. It runs in browsers, Node and workers; bindings for React, Vue, Solid and Svelte are optional packages.

- [The problem](#the-problem)
- [What StatemanJS guarantees](#what-statemanjs-guarantees)
- [What else it does](#what-else-it-does)
- [Performance](#performance)
- [Installation](#installation)
- [Usage](#usage)
- [Reading state](#reading-state)
- [Addresses and totals](#addresses-and-totals)
- [Computed state and selectors](#computed-state-and-selectors)
- [Asynchronous work](#asynchronous-work)
- [Supported values](#supported-values)
- [Tables](#tables)
- [Framework bindings](#framework-bindings)
- [For AI coding assistants](#for-ai-coding-assistants)
- [Migrating from 1.x](#migrating-from-1x)
- [API summary](#api-summary)
- [Contributing](#contributing)
- [License](#license)

## The problem

Most stores hold the object you gave them and hand the same object back. Nothing stops code from changing it directly, and the store does not notice. This runs without an error in Zustand:

```ts
import { createStore } from "zustand/vanilla";

const input = { user: { name: "Finn" } };
const store = createStore(() => input);

input.user.name = "Jake"; // the store now says "Jake"; no subscriber was told
store.getState().user.name = "Ice King"; // same: changed silently
```

A second kind of bug comes from updates that stop halfway. In MobX an action that throws keeps the writes it made before the error:

```ts
import { action, observable } from "mobx";

const account = observable({ balance: 100, history: [] as string[] });

const withdraw = action(() => {
    account.balance -= 150;
    account.history.push("withdraw 150");
    throw new Error("Insufficient funds");
});

try { withdraw(); } catch {}
account.balance; // -50
```

Neither library is broken: both leave this protection to you in exchange for doing less work. But these are ordinary mistakes in a large codebase, and they are hard to find, because the state is wrong long before anything fails.

## What StatemanJS guarantees

The store copies what you give it, protects what it hands out, and applies each update as a whole.

`createState` copies the value you give it, and everything you read back is read-only. Code outside the store cannot change the state by accident; the only way in is `set`, `update` or an address.

```ts
const input = { user: { name: "Finn" } };
const store = createState(input);

input.user.name = "Jake"; // the store does not see this
store.get().user.name; // "Finn"
store.get().user.name = "Jake"; // rejected by TypeScript; TypeError at run time
```

Everything written to the draft inside one `update` is committed together, and subscribers are notified once. If the callback throws, nothing is committed and nobody is notified.

```ts
const bank = createState({ checking: 100, savings: 0 });
let notifications = 0;
bank.subscribe(() => notifications++);

bank.update((draft) => {
    draft.checking -= 30;
    draft.savings += 30;
}); // one notification; nobody sees 70 and 0

try {
    bank.update((draft) => {
        draft.checking -= 500;
        if (draft.checking < 0) throw new Error("Insufficient funds");
        draft.savings += 500;
    });
} catch {}

bank.get(); // { checking: 70, savings: 30 }
notifications; // 1
```

The repository benchmark checks these properties for seven libraries by trying to break each one. StatemanJS is the only one that passes all six checks. Results of the December 2026 run:

| Library | Input is copied | Reads are protected | A failed update leaves no trace | Subscribers see consistent state | Earlier reads stay intact | Typed arrays are protected |
| --- | --- | --- | --- | --- | --- | --- |
| **StatemanJS** | yes | yes | yes | yes | yes | yes |
| Redux Toolkit | yes | yes | yes | yes | yes | no |
| MobX | yes | no | no | yes | no | no |
| Valtio | no | snapshots only | no | no | snapshots only | no |
| Zustand | no | no | yes¹ | yes | yes | no |
| TanStack Store | no | no | yes¹ | yes | yes | no |
| Jotai | no | no | yes¹ | yes | yes | no |

¹ These libraries build the new state before storing it, so an error raised while building it leaves the old state in place.

Redux Toolkit comes closest: it passes five of the six, by adding Immer, freezing and a layer of actions and reducers on top of a plain store, and it installs six dependencies to do so. StatemanJS is built around these guarantees from the inside. That is why it has no dependencies at all, gives the guarantees through four plain methods, extends them to binary data, and stays fast when the state grows (see [Performance](#performance)). In the other libraries they are yours to add and to keep: clone on the way in, freeze on the way out, and write every update so that it cannot stop halfway. [How the checks work](benchmark/README.md#application-guarantees)

## What else it does

### References that follow their object

`get()` returns the committed state as it is now; that value never changes afterwards. `live()` returns a read-only reference that always shows the current contents of the same object, even after the object moves to another position.

```ts
const board = createState({ rows: [{ name: "A" }, { name: "B" }] });
const before = board.get();
const first = board.live().rows[0];

board.update((draft) => {
    const row = draft.rows.shift()!;
    row.name = "Moved";
    draft.rows.push(row);
});

before.rows[0].name; // "A": the snapshot kept its version
first.name; // "Moved": the reference followed the row
board.live().rows[1] === first; // true
```

### One field at a time

An address points at one value. You can write to it and subscribe to it without touching the rest of the state. `sumBy` keeps a total of a numeric field and updates it by difference when a record changes.

```ts
const uploads = createState({ files: [{ sent: 0 }, { sent: 0 }] });
const totalSent = uploads.sumBy("files", "sent");
const firstSent = uploads.at("files", 0, "sent");

firstSent.subscribe((bytes) => console.log(bytes));
firstSent.set(4096); // logs 4096
totalSent.get(); // 4096
```

## Performance

The repository benchmark runs 52 application profiles (18 workloads at several sizes) on Node 24 and Chrome, the same scenario for all seven libraries. Numbers below are from the December 2026 run.

**Large collections.** An update costs in proportion to what changed, not to the size of the collection. Libraries that copy the collection on every update slow down sharply as it grows:

| Profile | StatemanJS | Median of the other six | Difference |
| --- | --- | --- | --- |
| Dictionary of 20,000 records, add and remove a key | 1.8 ms | 856 ms | 470× |
| Selection in 20,000 rows | 3.2 ms | 271 ms | 84× |
| Scan of 4,096 uploads | 3.6 ms | 81 ms | 23× |

Because of these profiles StatemanJS has the lowest total time over all 52 on both engines: 205 ms on Node against 542 ms for the next library, 164 ms against 446 ms on Chrome. Without them it is fourth of seven by total.

**Against Redux Toolkit**, the only other library that protects both input and reads, StatemanJS was faster in 38 of the 52 profiles on Node and 35 on Chrome, with a median advantage of 1.5 times and up to 490 times on large dictionaries. Redux Toolkit was ahead mainly in catalog filtering and binary packets. Redux Toolkit is a fair picture of what these guarantees cost when they are added to a plain store afterwards.

**Against stores that do not protect state**, StatemanJS does more work per operation, and on small state that shows: the fastest of them (usually Zustand) finished a cycle a median of 4.6 times sooner on the smallest stores and 2.1 times on the largest. In absolute terms the difference is 1.3 to 1.8 ms per cycle of a few hundred edits and reads, a few microseconds per operation. On the largest stores StatemanJS beat every unprotected library in five profiles.

**Tables** go further: with a million rows, one edit takes 13 ns against 0.8 ms for an immutable update in Zustand. See [Tables](#tables).

Typical single operations, warmed up, on Node 24:

| Operation | Time |
| --- | --- |
| Write one field through an address | 0.02 µs |
| `update` of one field, no subscribers | 0.09–0.26 µs |
| The same `update` with one subscriber on the whole state | 0.87–2.9 µs |
| `get()` after one edit, 4,096 rows with nested objects | 0.05 ms |
| First `update` and first `get()` in a new process | 0.80–0.86 ms |

Things to know:

- **Code size** is about 29 kB minified and gzipped. That is the whole cost: there are no dependencies.
- **Small stores from a cold start** are where unprotected stores lead: loading and warming up dominates, and StatemanJS is in the lower half of the seven in 30 of the 52 Node profiles, most of them small.
- **A subscriber on the whole state of a very large array** receives a new snapshot each time: 2.8 µs per edit at 1,000 rows, 0.6 to 0.8 ms at a million. Subscribe to an address or a selector instead, or use a [table](#tables).
- **Indexed loops over large typed arrays** are slower than `reduce` and the other iteration methods, which read the native storage directly.

Run `pnpm benchmark` to reproduce. The report shows the guarantee matrix and every profile, including the ones StatemanJS loses. [Benchmark method](benchmark/README.md)

## Installation

```bash
npm i @persevie/statemanjs
```

The package ships ES modules, CommonJS and TypeScript declarations, and its code targets ES2020. It is tested on Node 24 and measured in Chrome. Snapshot reuse needs `WeakRef`; without it the store works and builds each snapshot in full.

No framework is required. Bindings for React, Vue, Solid and Svelte are separate optional packages; see [Framework bindings](#framework-bindings).

## Usage

### Create a store

```ts
import { createState } from "@persevie/statemanjs";

type User = { name: string; age: number; hobbies: string[] };

const user = createState<User>({ name: "Finn", age: 13, hobbies: [] });
const counter = createState(0);
```

### Change the state

`set` replaces the whole value. It returns `false` and notifies nobody when the new value is the same as the current one.

```ts
counter.set(2);
counter.set(counter.get() * 2); // 4
```

`update` changes part of an object or array. Write to the draft it gives you. The callback must be synchronous.

```ts
user.update((draft) => {
    draft.age += 1;
    draft.hobbies.push("adventure");
});
```

A draft is valid only inside its `update` call. Using it later throws `TypeError`. Calling `set` or `update` on the same store from inside its own `update` callback throws `Error: Cannot write during an update`; write to the draft instead.

### Subscribe to changes

`subscribe` calls your function after every committed change and returns a function that removes the subscription.

```ts
const stop = counter.subscribe((value) => console.log(value));
counter.set(5); // logs 5
stop();
```

Options narrow down when the subscriber is called:

```ts
// only when the condition holds for the new state
counter.subscribe((value) => console.log("even", value), {
    notifyCondition: (value) => value % 2 === 0,
});

// only when one of the listed paths changed
user.subscribe((state) => console.log(state.name), { properties: ["name"] });
user.subscribe((state) => console.log(state.hobbies.length), {
    properties: ["hobbies"],
});
```

A path in `properties` is a dotted string such as `"info.hobbies"`. Replacing the whole root with `set` matches every filter.

`unsubscribeAll()` removes all subscribers except those created with `protect: true`; a protected subscriber can only be removed by its own `stop` function. `getActiveSubscribersCount()` returns the number of active subscriptions.

If a subscriber throws, it is removed, a warning is printed, and the other subscribers still run.

### Write from a subscriber

A subscriber may write to the store that is notifying it. The write is committed at once, and its notification is delivered after the current one, so every subscriber receives the versions in order.

```ts
const stock = createState({ count: 12 });

stock.subscribe((state) => {
    if (state.count > 10) stock.set({ count: 0 });
});
stock.subscribe((state) => console.log(state.count));

stock.set({ count: 11 }); // logs 11, then 0
```

Computed states, selectors and `sumBy` totals are calculated from the current state, so in this situation they may skip an intermediate value. After 100 such writes in a row the next one throws, which stops a subscriber that writes on every notification.

### Batch notifications

With `batch: true`, several writes in the same tick produce one notification, delivered in a microtask with the latest state. Reads always see the latest state immediately.

```ts
const position = createState({ x: 0, y: 0 }, { batch: true });
position.subscribe((state) => console.log(state.x, state.y));

position.update((draft) => { draft.x = 1; });
position.update((draft) => { draft.y = 2; });
// logs "1 2" once, after the current task
```

## Reading state

| Call | Returns | Use it when |
| --- | --- | --- |
| `store.get()` | A frozen snapshot of the whole state | You need the state as it is now, and it must not change under you |
| `store.get("cart", "total")` | The current value at one path, or `undefined` | You need one field |
| `store.live()` | A read-only reference that follows edits | You keep a reference for a long time and always want current data |
| `store.copy()` | An independent writable copy | You want to edit or export the data outside the store |

The difference between a snapshot and a live reference is shown [above](#references-that-follow-their-object).

Calling `get()` again without a change in between returns the same snapshot object. After a change, the new snapshot shares every untouched branch with the previous one, so comparing branches with `===` tells you what changed.

Subscribers receive a snapshot. A live reference stays read-only everywhere, including inside `update`.

## Addresses and totals

`store.at(...path)` creates an address for one position in the state.

```ts
const form = createState({ fields: { email: "", age: 0 } });
const email = form.at("fields", "email");

const stop = email.subscribe((value) => console.log(value));
email.set("finn@example.com"); // logs the new value
```

- `address.set(value)` writes one existing scalar field (string, number, boolean, bigint, `null`, `undefined`). Use `update` to replace objects, add properties or change array length.
- `address.subscribe(listener)` is called only when that value changes.
- An address follows its position. `at("files", 0)` reports when a different file arrives in slot 0, not when the file in slot 0 changes inside. To follow a field of that file, address the field: `at("files", 0, "sent")`.
- For a `Map` entry or `Set` membership, pass `{ key: value }` as the path segment.

To write several fields in one atomic step, use `updateFields`:

```ts
const age = form.at("fields", "age");

form.updateFields((write) => {
    write(email, "jake@example.com");
    write(age, 28);
}); // one notification
```

`store.sumBy(...path, field)` keeps the total of a numeric field over an array of records, as in the [example above](#one-field-at-a-time). The total has `get()` and `subscribe(listener)`. For non-negative safe integers the total is updated by difference when a record changes. Adding, removing or reordering records can require a new pass over the array.

## Computed state and selectors

`createComputedState` derives a value from one or more stores. It recalculates when a dependency changes and has no `set` or `update`.

```ts
import { createComputedState, createState } from "@persevie/statemanjs";

const problem = createState(false);

const status = createComputedState(
    () => (problem.get() ? "Houston, we have a problem" : "Everything is fine"),
    [problem],
);

status.subscribe((text) => console.log(text));
problem.set(true); // logs "Houston, we have a problem"
```

A selector is a computed state over a single store:

```ts
const state = createState({ count: 0, value: 42 });
const count = state.createSelector((current) => current.count);

count.subscribe((value) => console.log(value));
state.update((draft) => { draft.value = 43; }); // nothing logged
state.update((draft) => { draft.count = 1; }); // logs 1
```

A computed state subscribes to its dependencies while it has subscribers of its own and releases them when the last one leaves.

## Asynchronous work

The `update` callback is synchronous. Do asynchronous work before or after it, then write the result with an ordinary call.

```ts
const profile = createState({ name: "", loading: false });

async function load(request: Promise<{ name: string }>) {
    profile.update((draft) => { draft.loading = true; });
    const data = await request;
    profile.update((draft) => {
        draft.name = data.name;
        draft.loading = false;
    });
}
```

## Supported values

A store accepts primitives, plain objects, arrays, `Map`, `Set`, `Date`, and fixed-length `ArrayBuffer` storage with typed arrays or `DataView`. Shared references and cycles in the input are preserved in the copy.

Functions, getters and setters, class instances with custom prototypes, and shared or resizable buffers are rejected. Keep such resources outside the store and put their identifiers or plain data in the state.

Typed arrays keep their native storage. Iteration methods such as `reduce` are much faster on them than indexed reads in a loop:

```ts
const samples = createState({ values: new Float64Array([3, 5, 8]) });

const total = samples.get().values.reduce((sum, value) => sum + value, 0); // 16
samples.update((draft) => { draft.values[1] = 7; });
```

## Tables

`createTable` from `@persevie/statemanjs/table` holds large data with a fixed set of fields and a fixed number of rows: grids, telemetry, simulation state. It stores each field as a column, so the cost of editing a cell or changing the row order does not depend on the number of rows. It gives the same guarantees as a store: input is copied, writes happen only inside `update`, and `update` is atomic.

```ts
import { createTable } from "@persevie/statemanjs/table";

const orders = createTable(["id", "status"], [
    { id: 1, status: "open" },
    { id: 2, status: "open" },
]);

const first = orders.at(0)!; // a live row
orders.subscribeCell(0, "status", () => console.log(first.status));

orders.update(() => { first.status = "paid"; }); // logs "paid"
orders.every(["status"], (status) => status === "paid"); // false
```

Measured with a million rows of 16 numeric fields on Node 24.23.0, on one machine:

| Operation | Table | `createState` | Zustand |
| --- | --- | --- | --- |
| Edit one cell, with a subscriber on everything | 13 ns | 0.6–0.8 ms | 0.8–0.9 ms |
| Move every row one position, same subscriber | 9 ns | 17 ms | 2.5–3.9 ms |
| Sum one field over all rows | 1.1 ms | 17–20 ms | 1.4–1.7 ms |
| Retained memory | 122 MB | 260 MB | 168 MB |

An edit through a column takes 13 ns; through a live row you already hold, about 60 ns. In `createState` about one such edit in twenty also waits 8 to 12 ms for garbage collection, because every notification of that subscriber builds a new million-element array. Without a subscriber on the whole state, `createState` edits a cell in 1 µs and moves the rows in 1.4 ms.

### When to use a table

| | Table | `createState` |
| --- | --- | --- |
| Values | Scalars only: numbers, strings, booleans, bigints, `null`, `undefined` | Nested objects, arrays, `Map`, `Set`, dates, byte storage |
| Rows | Fixed at creation | Add and remove freely |
| Cost of an edit | Constant | Constant without a subscriber on the whole state; grows with the collection with one |
| Total that stays current after each edit | Rescan the column: about 1 ms per million rows | `sumBy`: about 10 µs |

### Create a table

Pass the field names and the rows, or pass ready columns. The table copies the values; later changes to the input do not affect it.

```ts
const orders = createTable(["id", "status"], [
    { id: 1, status: "open" },
    { id: 2, status: "open" },
]);

const byColumn = createTable({
    id: new Uint32Array([1, 2]),
    status: ["open", "paid"],
});
```

Every row must have exactly the listed fields. Columns must have the same length.

### Read a table

`at(index)` returns a live row: it always shows the current values of the same record, also after the record moves. `snapshot(index)` returns a frozen copy of the values at the time of the call. Negative indices count from the end; an out-of-range index returns `undefined`.

```ts
const first = orders.at(0)!;
const before = orders.snapshot(0)!;

orders.update(() => { first.status = "paid"; });

before.status; // "open"
first.status; // "paid"
```

For a loop over one field, bind the column once. Reading a cell this way creates no row object.

```ts
const statuses = orders.column("status");
let open = 0;
for (let i = 0; i < statuses.length; i++) {
    if (statuses.at(i) === "open") open++;
}
```

A column also has `sum()` for a numeric field and `toArray()` for a writable copy in the current row order.

`every(fields, predicate)` scans the listed fields of every row and stops at the first row for which the predicate returns a falsy value:

```ts
orders.every(["status"], (status) => status === "paid"); // false
```

### Update a table

All writes happen inside `update`. Assign a field of a live row, or call `set` on a column.

```ts
orders.update(() => {
    first.status = "shipped";
    statuses.set(-1, "paid");
});
```

`update` is atomic. If the callback throws, cell values and row order return to what they were before the call, no subscriber is notified, and the error reaches the caller.

A write outside `update` throws. An out-of-range `column.set` throws `RangeError`.

### Change the row order

Inside `update`, `rotate(distance)` moves the logical start of the table in constant time, and `reorder(positions)` applies a complete permutation. Live rows keep pointing at their records.

```ts
orders.update((table) => {
    table.rotate(1); // the second row is now first
});
```

### Subscribe to a table

`subscribe(listener)` is called after every update that changed a cell or the order. `subscribeCell(index, field, listener)` is called when that cell changes; it follows the row that was at `index` when the subscription was made. Both return a function that removes the subscription.

```ts
const stop = orders.subscribeCell(0, "status", () => console.log(first.status));
orders.update(() => { first.status = "delivered"; }); // logs "delivered"
stop();
```

## Framework bindings

The core does not depend on a framework: `subscribe` is all a view layer needs. The bindings are small optional packages that connect a store to a component.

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

| Framework | Package |
| --- | --- |
| React 18 and 19 | [`@persevie/statemanjs-react`](src/statemanjs-react/README.md) |
| Vue 3 | [`@persevie/statemanjs-vue`](src/statemanjs-vue/README.md) |
| Solid | [`@persevie/statemanjs-solid`](src/statemanjs-solid/README.md) |
| Svelte | [`@persevie/statemanjs-svelte`](src/statemanjs-svelte/README.md) |

## For AI coding assistants

[`llms.txt`](llms.txt) is a compact reference of the 2.0 API: every method with its signature, the rules, the error messages and the differences from 1.x. It is included in the npm package.

## Migrating from 1.x

Version 2 copies its input, returns read-only values and commits the edits of one `update` together. The [migration guide](MIGRATION.md) lists the changes with examples.

[Release notes](releases/v2.0.0.md) · [Changelog](CHANGELOG.md)

## API summary

`createState(initial, options?)` returns a store. Options: `batch`.

| Method | Description |
| --- | --- |
| `get()` | Frozen snapshot of the current state |
| `get(...path)` | Current value at a path, or `undefined` |
| `live()` | Read-only reference that follows edits |
| `copy()` | Independent writable copy |
| `set(value)` | Replace the state; returns `false` if nothing changed |
| `update(draft => ...)` | Atomic edit through a draft; returns `false` if nothing changed |
| `at(...path)` | Address with `set(value)` and `subscribe(listener)` |
| `updateFields(write => ...)` | Atomic write to several addresses |
| `sumBy(...path, field)` | Maintained total of a numeric field, with `get()` and `subscribe(listener)` |
| `subscribe(callback, options?)` | Subscribe; options `notifyCondition`, `properties`, `protect`; returns an unsubscribe function |
| `unsubscribeAll()` | Remove all unprotected subscribers |
| `getActiveSubscribersCount()` | Number of active subscriptions |
| `createSelector(fn, options?)` | Computed state over this store |

`createComputedState(callback, deps, options?)` returns a computed state with `get()`, `subscribe()`, `unsubscribeAll()`, `getActiveSubscribersCount()` and `copy()`. Options: `batch`, `defaultComparator`, `customComparator`.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
