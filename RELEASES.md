# StatemanJS Releases

Release notes in descending version order. For the list of changes see the [changelog](CHANGELOG.md).

This file is generated from the notes in `releases/`. Edit the notes and run `pnpm run docs:generate`.

---

# v2.0.0

In 2.0 each store owns its state. It copies the value you give it, hands out read-only snapshots and live references, and commits the edits of one `update` together. If an `update` throws, nothing is committed and nobody is notified.

## Upgrade from 1.x

Writes go through the draft of `update`, the callback is synchronous, and the state holds data rather than resources. `get()` now returns a frozen snapshot; use `live()` where old code kept a reference and expected it to stay current. `unwrap()` is now `copy()`, and `asyncAction`, the `DEBUG` API and the comparator options of `createState`, `set` and `update` are removed. The [migration guide](https://github.com/persevie/statemanjs/blob/main/MIGRATION.md) lists every change with examples.

## Packages

| Package | Version | Peer dependency |
| --- | --- | --- |
| `@persevie/statemanjs` | 2.0.0 | None; no runtime dependencies |
| `@persevie/statemanjs-react` | 2.0.0 | React 18 or 19 |
| `@persevie/statemanjs-vue` | 2.0.0 | Vue 3.5.46 or later in major 3 |
| `@persevie/statemanjs-solid` | 2.0.0 | Solid 1.9.20 or later in major 1 |
| `@persevie/statemanjs-svelte` | 2.0.0 | None; implements the Svelte store contract |

The package has two entry points: the package root with `createState`, and `@persevie/statemanjs/table` with `createTable` for large data with fixed fields and a fixed number of rows. A table edits one cell in tens of nanoseconds at a million rows, and its `update` is atomic like the store's. [Table guide](https://github.com/persevie/statemanjs#tables)

## Performance

All figures are from Node 24.23.0 on one machine.

### Typical costs

| Operation | Time |
| --- | --- |
| Write one scalar field through an address, warmed up | 0.02 µs |
| `update` of one field, no root subscriber, warmed up | 0.09–0.26 µs |
| The same `update` with one root subscriber | 0.87–2.9 µs |
| First `update` and first `get()` in a new process | 0.80–0.86 ms |
| Updates 2 to 41 in a new process, field at depth 3, no subscriber | 5.2 µs each |
| The same with one root subscriber | 34–36 µs each |

Each publication to a root subscriber builds a frozen snapshot, which is why a subscriber raises the cost of an update. The measured state had about two dozen nodes.

### Comparison with other libraries

The repository benchmark runs 18 application workloads at several sizes, 52 profiles in total, against seven libraries, and first checks what each library guarantees. StatemanJS is the only one that passed all six integrity checks; Redux Toolkit passed five (typed arrays in its reads can be written), and the other five libraries fail input isolation or read protection.

- On large collections an update costs in proportion to what changed, while most other libraries copy the collection: for a dictionary of 20,000 records StatemanJS took 1.8 ms against a median of 856 ms for the other six, for a selection in 20,000 rows 3.2 ms against 271 ms. Because of these profiles its total over all 52 is the lowest on both engines (205 ms on Node against 542 ms for the next library); without them it is fourth of seven.
- Against Redux Toolkit, StatemanJS was faster in 38 of the 52 profiles on Node and 35 on Chrome, with a median advantage of 1.5 times.
- Stores that do not protect state do less work per operation and lead on small state: the fastest of them, usually Zustand, finished a cycle a median of 4.6 times sooner on the smallest stores and 2.1 times on the largest. The difference is 1.3 to 1.8 ms per cycle of a few hundred edits and reads. StatemanJS is in the lower half of the seven in 30 Node profiles and 30 Chrome profiles, mostly small stores measured from a cold start.
- With a million rows, a table edits one cell in 13 ns; an immutable update of the same data in Zustand takes 0.8 ms.

[Benchmark method](https://github.com/persevie/statemanjs/blob/main/benchmark/README.md)

### Costs to be aware of

- **Indexed loops over protected typed arrays.** With a 32,768-element `Float64Array`, a frame of 32 edits and eight scans took 24.5 ms with indexed reads and 0.62 ms with `reduce()`. TanStack Store took 0.83 ms and 2.55 ms for the same two forms. Prefer `reduce` and the other iteration methods.
- **Keeping an old snapshot across a structural edit** of a large collection, and **filtering a large catalog on every publication**, cost much more than reading ordinary arrays. The full catalog workload is also slow on WebKit's JavaScriptCore.
- **Snapshot reuse moves some work to edits.** Reading after an edit is 20 to 250 times faster for rows with nested objects and arrays. In exchange, with 4,096 rows:
    - an edit of a row with nested objects that is not followed by a read is up to 10% slower;
    - a dictionary of 20,000 records with one insertion and one deletion per edit is 5–11% slower, because the bookkeeping visits every record when the set of keys changes;
    - a short run of edits and reads on 1,024 scalar records is up to 9% slower, and within 3% after warm-up.
