# Changelog

All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

This file is generated from the entries in `releases/changelog/`. Edit the entry and run `pnpm run docs:generate`.

## [v2.0.0] - 2026-12-13

> Full release notes: [releases/v2.0.0.md](./releases/v2.0.0.md)

The store now owns its state: it copies the value it is given, hands out read-only snapshots and live references, and commits the edits of one `update` together. The React, Vue, Solid and Svelte adapters are released at 2.0.0 with it. [Migration guide](https://github.com/persevie/statemanjs/blob/main/MIGRATION.md) · [Release notes](https://github.com/persevie/statemanjs/blob/main/releases/v2.0.0.md)

### Breaking

- `createState(initial)` copies its input. A later write to the object passed in, or to a value read from the store, does not reach the store. Write through `set`, `update` or an address.
- `get()` returns a frozen snapshot of the committed state. It does not change afterwards. Use `live()` for a read-only reference that follows edits.
- `update(draft => …)` is atomic. All edits of one call are committed together with one notification; if the callback throws, nothing is committed and nobody is notified. The callback must be synchronous, and the draft is valid only during the call.
- A write to a store from inside its own `update` or `updateFields` callback throws `Cannot write during an update`.
- Supported values are primitives, plain objects, arrays, `Map`, `Set`, `Date` and fixed-length `ArrayBuffer` storage with typed arrays or `DataView`. Functions, accessors, class instances and shared or resizable buffers are rejected.
- `unwrap()` is replaced by `copy()`, which returns an independent writable copy.
- Removed the debug history (`DEBUG`, `transactionsLen`) and the comparator options of `createState`, `set` and `update`. Computed states keep `defaultComparator` and `customComparator`.
- Removed `asyncAction`. Use a plain async function that calls `set` or `update` on the store; its errors are no longer wrapped.
- Internal file paths are private. The public entry points are the package root and `@persevie/statemanjs/table`.

### Added

- `live()`: a read-only reference to an object that always shows its current contents, including after the object moves to another position.
- `get(...path)`: the current value at one path, or `undefined`.
- `at(...path)`: an address for one position, with `set(value)` for an existing scalar field and `subscribe(listener)` for changes at that position. A `Map` entry or `Set` membership is addressed with a `{ key }` segment.
- `updateFields(write => …)`: writes several scalar addresses atomically with one notification.
- `sumBy(...path, field)`: a maintained total of a numeric field over an array of records. For non-negative safe integers it is updated by difference when a record changes.
- Writes from a subscriber. A subscriber may write to the store that is notifying it. The write is committed at once, returns its result and throws its own errors; its notification is delivered after the current one, so subscribers receive versions in commit order. Computed states, selectors and `sumBy` may skip an intermediate value. After 100 such writes in a row the next one throws.
- `@persevie/statemanjs-svelte`: a new package with `asSvelteStore(store)`, which wraps a store or computed state as a Svelte readable.
- `@persevie/statemanjs/table`: `createTable` for fixed-schema scalar rows stored in columns, with live row handles, column views, field scans, cell subscriptions and order changes. Editing a cell or rotating the rows takes tens of nanoseconds at any table size, and `table.update` is atomic: if its callback throws, cell values and row order are restored and nobody is notified. See the [table guide](https://github.com/persevie/statemanjs#tables).
- TypeScript read types mark nested objects, collections, dates and byte storage as read-only.

### Changed

- Snapshots share unchanged branches. After an edit, `get()` rebuilds only the ancestors of the changed value; every untouched branch is the same object as in the previous snapshot, so `===` shows what changed. Calling `get()` again without a change returns the same object. Runtimes without `WeakRef` build each snapshot in full.
- Typed arrays keep their native storage. Iteration methods such as `reduce` read elements directly and are much faster than indexed reads in a loop.
- Shared references and cycles in the input are preserved in the store's copy.
- A computed state subscribes to its dependencies only while it has subscribers of its own.
- The core and the table entry points call saved built-in methods. Replacing `Function.prototype.call`, `apply`, `bind` or `Reflect.apply` after the module has loaded does not expose private store objects. Setters added to `Object.prototype` do not intercept the library's own fields. Replacing other built-ins, such as `Map.prototype.set`, is outside this protection.

### Fixed

- Update tracking, `properties` filters, batching, lazy computed reads and recovery after an error in a computed graph.
- React: consistent value on mount. Vue: updates of object values. Solid: cleanup on client and server.

### Performance

Measured on Node 24.23.0 on one machine.

- A warm `update` of one field without a root subscriber takes 0.09–0.26 µs; with one root subscriber 0.87–2.9 µs. A scalar write through an address takes 0.02 µs.
- `get()` after one scalar edit of a 4,096-row array takes 0.05 ms for rows with nested objects and arrays.
- In a new process, the first `update` and first `get()` together take 0.80–0.86 ms.
- In the repository benchmark of 52 application profiles and seven libraries, StatemanJS is the only one that passed all six integrity checks; Redux Toolkit passed five. On large collections StatemanJS was 20 to 470 times faster than the median of the other six. It was faster than Redux Toolkit in 38 profiles on Node and 35 on Chrome (median 1.5 times). The fastest library without these guarantees was a median of 2.1 to 4.6 times quicker, and StatemanJS is in the lower half of the seven in 30 Node profiles and 30 Chrome profiles, mostly small stores.

Costs to be aware of are listed in the [release notes](https://github.com/persevie/statemanjs/blob/main/releases/v2.0.0.md#costs-to-be-aware-of).

## [v1.8.0] - 2025-10-28

### Added

#### Core Features

- **Computed Scheduler**: Implemented global deferred computed scheduler (`computedScheduler.ts`) that resolves diamond dependency problems by ensuring computed values are recomputed only once per update wave
- **Update Generation Tracking**: Added `UpdateGeneration` class to prevent duplicate recomputations in complex dependency graphs
- **Batching Support**: New `batch` option in `StatemanjsOptions` enables microtask-based batching of subscriber notifications for better performance
- **FinalizationRegistry Integration**: Automatic cleanup of garbage-collected subscribers prevents memory leaks without manual unsubscribe calls
- **Lazy Computed Evaluation**: Computed states now calculate values only when accessed or when they have active subscribers

#### Performance Optimizations

- **Primitive Fast-Path**: Ultra-fast code path for primitive state values (numbers, strings, booleans) bypassing Proxy overhead
- **WeakMap-Based Proxy Cache**: Replaced string-based Map cache with WeakMap for automatic garbage collection and better memory management
- **String-Based Path Tracking**: Optimized property path tracking using string concatenation instead of arrays (faster and less memory)
- **Precompiled Comparators**: Comparator functions are now precompiled at initialization to avoid switch statements in hot paths
- **Array Accessor Method Proxying**: Added support for tracking changes through array methods: `find()`, `filter()`, `map()`, `at()`, `slice()`, `concat()`, `reduce()`, `reduceRight()`, `flatMap()`
- **Lazy Computed Recomputation**: Computed states now skip recomputation when no subscribers are active, saving CPU cycles
- **Diamond Dependency Resolution**: Deferred scheduler ensures computed states in diamond-shaped dependency graphs receive correct values without glitches or duplicate recomputations

#### API Enhancements

- **Computed Dependencies**: `createComputedState` now accepts both `StatemanjsAPI` and `StatemanjsComputedAPI` as dependencies, enabling computed chains
- **Deep Clone in Unwrap**: `unwrap()` method now returns a deep clone using `structuredClone` (with JSON fallback) to prevent accidental mutations
- **Skip Generation Increment**: Internal `skipGenerationIncrement` option for computed states to avoid generation counter interference
- **Cyclic Dependency Detection**: Added cycle detection in computed states with clear error messages preventing infinite loops

### Changed

#### Breaking Changes

- **File Structure**: Moved shared entities and utilities to `shared/` directory:
    - `entities.ts` → `shared/entities.ts`
    - `utility.ts` → `shared/utility.ts`
- **Jest Config**: Converted TypeScript Jest configs to JavaScript (`jest.config.ts` → `jest.config.js`) for better compatibility

#### Internal Improvements

- **Path Representation**: Internal property paths now use dot-separated strings instead of arrays for better performance
- **Subscriber Notification**: Refactored subscriber notification logic to support both synchronous and batched modes
- **Proxy Handler**: Simplified proxy handler logic by removing unnecessary path manipulations
- **Error Handling**: Improved error messages for cyclic dependencies and primitive state updates

### Tests

- Added test for `unwrap()` method behavior
- Added tests for array accessor methods (`find()`, `filter()`, `map()`, `at()`, `slice()`)
- Added Vue integration test for hook usage outside component scope
- All existing tests pass with new optimizations

### Documentation

- Updated README with architectural requirements section ("Why Statemanjs")
- Added detailed performance benchmarks
- Documented diamond dependency resolution and scheduler implementation

### Build & Tooling

- Fixed module imports in build scripts (added `.js` extensions for CommonJS compatibility)
- Updated test runner to use `.js` config files
- Improved publish script with proper file extension handling

---
