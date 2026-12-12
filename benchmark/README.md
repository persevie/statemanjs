# Global state-management benchmark

The benchmark compares StatemanJS with six other state-management libraries on
application workloads. It also checks observable behavior: notifications,
isolation, rollback and storage of built-in types.

## How to run

Use the pinned Node and pnpm versions. From the repository root:

```sh
pnpm install --frozen-lockfile
pnpm benchmark          # full run
pnpm benchmark --quick  # short run for CI
```

- The command builds the core before timing begins.
- The browser phase needs Google Chrome.
- No outside server is required.
- Each invocation writes its own directory under `benchmark-results/` and prints
  its path.
- A failed assertion exits the command with an error.

| Run     | Profiles                                         | Node rounds | Chrome blocks | Frames per round | Large array |
| ------- | ------------------------------------------------ | ----------- | ------------- | ---------------- | ----------- |
| Full    | all 52                                           | 6           | 6             | 6                | 1,000,000   |
| `quick` | the smallest profile of each of the 18 workloads | 1           | 1             | 2                | 10,000      |

To render an existing result again without repeating measurements:

```sh
node benchmark/report.cjs <result-directory>
```

To verify the rendered tables in Chrome:

```sh
node scripts/check-benchmark-report.cjs <result-directory>
```

## What is measured

A run has five phases.

| Phase        | Engine | What it does                                                                                                 |
| ------------ | ------ | ------------------------------------------------------------------------------------------------------------ |
| Timing       | Node   | Runs every library, workload profile and method in its own worker process, sequentially, in production mode. |
| Large array  | Node   | StatemanJS only: batched insertion of rows, a full scan that validates each row, then point edits.           |
| Capabilities | Node   | Application guarantees and API operation timings, all in one process.                                        |
| Contracts    | Node   | Observed guarantees of each library and creation and replacement of 43 storage types.                        |
| Timing       | Chrome | Replays the Node profiles in the browser.                                                                    |

### Timing in Node

- Rounds alternate the method order: every second round reverses it, and each
  round rotates the starting method.
- Each round records:
    - setup (construction) and subscription time;
    - per-frame time of the whole cycle, of the read and of publish and delivery
      (the cycle minus the read);
    - retained heap after garbage collection;
    - the number of checked reads and delivered notifications.
- Every profile checks its reads, its field notifications and its final state
  against a separate reference trace. A mismatch fails the run.
- Unsupported combinations are skipped with an explicit reason.
- Live reads and snapshot reads are labeled as separate methods.

### Timing in Chrome

- Chrome replays the same profiles as Node: 52 in six blocks, or 18 in one
  block for `--quick`.
- It takes the profile indices, frame count and method order from the adjacent
  `node.json`.
- Before running, it checks the input hashes and library versions recorded by
  Node. For each method it checks reads, delivered notifications, skips and the
  frame count against the Node result.
- Each block starts a new browser. Each method runs on a fresh page.
- The page is a cross-origin isolated document: Playwright serves it locally
  with COOP and COEP headers for finer timer resolution.
- Browser measurements include the same application operations, without the
  Node-only retained heap probe.

### Large array

- Inserts 1,000,000 rows (10,000 for `--quick`) in batch mode, one `update` per
  row, and checks that subscribers receive one delivery.
- Scans all rows and validates each one.
- Runs five series of 1,000 point edits to the middle row.
- Records peak process memory (RSS).

### Application guarantees

Three hand-written cases, each with an expected trace:

| Case                                  | What happens                                                                              |
| ------------------------------------- | ----------------------------------------------------------------------------------------- |
| Transfer between accounts             | The subscriber reads both balances from inside its notification.                          |
| Form with a single-field subscription | One field changes on every edit; the observed field changes on every fourth.              |
| Form remount and version history      | Same as the form, but every 16 edits the subscription is replaced and a version is saved. |

- Each case makes 128 publications per round.
- Each library runs seven times, once in each execution position.
- The result records missed, extra and inconsistent synchronous notifications,
  wrong reads, stale callbacks after unsubscribe, saved versions, input
  aliasing, writes through public reads and cancellation.
- The cancellation probe has two failure paths, labeled separately: a mutable
  draft that throws, and validation before `set`.
- Times exclude setup and these destructive probes.

### API operations

- Covers the main state, computed and address interfaces and table operations.
- Each value is the time of a batch of 128 calls. Seven batches are saved per
  operation.
- Includes same-result comparisons of point reads and derived totals after a
  publication.
- Cold construction and repeated access are separate rows.
- An operation label describes everything inside the timer.
- All operation timings share one Node process.

### Contracts

- Probes each library with a field that starts at 1: an outside write to the
  input, a publication, a write through a read, a write to a `Float64Array`, and
  a draft that throws.
- Verifies StatemanJS ownership, rollback, protected reads and live references.
- The storage matrix creates and replaces one representative value for each of
  43 types in each library.
- "Integrity" here means observable state behavior in these fixtures.

## Libraries and workloads

The full run uses the built StatemanJS package and the public vanilla APIs of:

- TanStack Store
- Zustand
- Redux Toolkit
- Jotai
- MobX
- Valtio

Library specifics in the timing suite:

- Redux Toolkit uses its built-in listener middleware when a profile observes
  fields. Its raw `store.subscribe` observes the whole store.
- Zustand uses `getState` and replacement, with `subscribeWithSelector` for
  watched fields.
- Valtio subscriptions are synchronous. Valtio's default proxy skips DataView;
  its `ref` method assigns a new buffer together with both views.

There are 18 workloads and 52 profiles. A profile is a workload with one size
and one read cadence. A cadence of N means the result is read after every Nth
edit and after the last one.

| Workload id     | Workload                                                | Sizes                             | Cadence | Edits per frame |
| --------------- | ------------------------------------------------------- | --------------------------------- | ------- | --------------- |
| `uploadEta`     | Upload queue, ETA of the changed file                   | 64, 4,096                         | 1       | 100             |
| `uploadScan`    | Upload queue, total bytes sent                          | 64, 4,096                         | 1       | 100             |
| `form`          | Form with input validation                              | 16, 128, 1,024                    | 1       | 48              |
| `observedForm`  | Form with address subscribers                           | 16, 128, 1,024                    | 1       | 48              |
| `catalog`       | Catalog, filter and stock                               | 128, 2,000, 20,000; 2,000, 20,000 | 8; 1    | 24              |
| `cart`          | Cart, total recalculation, coupon change                | 12, 128, 1,024                    | 1       | 48              |
| `dictionary`    | Normalized catalog, insertion and removal               | 128, 2,000, 20,000                | 1       | 32              |
| `board`         | Kanban, card moves and window reads                     | 128, 1,024, 4,096                 | 1       | 30              |
| `chat`          | Chat, bounded history and latest messages               | 128, 1,024, 8,192                 | 1       | 36              |
| `document`      | Editor, string edit and local preview                   | 256, 8,192, 131,072               | 1       | 56              |
| `settings`      | Nested settings, JSON export                            | depth 4, 12, 24                   | 4       | 40              |
| `selection`     | Map and Set filters with update time                    | 128, 2,000, 20,000                | 2       | 32              |
| `floatIndexed`  | Float64Array telemetry, indexed loop                    | 128, 4,096, 32,768                | 4       | 32              |
| `floatReduce`   | Float64Array telemetry, reduce                          | 128, 4,096, 32,768                | 4       | 32              |
| `floatChannels` | Telemetry dashboard, 128 selected channels              | 32,768                            | 4       | 32              |
| `bigInt`        | Integer telemetry, BigInt64Array                        | 128, 4,096, 32,768                | 4       | 32              |
| `pixels`        | Byte frame, Uint8Array                                  | 128, 4,096, 32,768                | 4       | 32              |
| `packets`       | Packets, shared ArrayBuffer for DataView and Uint8Array | 128, 4,096, 65,536                | 1       | 32              |

The workloads are defined in `fixtures.cjs` and `upload-fixtures.cjs`.

## Score and method choice

### Methods

Each library may have several methods (implementations) of a workload. The
choices are listed in `methods.cjs`.

| Library             | Methods besides the default `live`                                                                                                                                     |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| StatemanJS          | `version` (snapshot via `get()`) everywhere; scalar addresses; `get(path)`; `sumBy`; typed-array `slice` before indexed iteration (`floatIndexed`, `bigInt`, `pixels`) |
| TanStack, Jotai     | one atom per row for forms and upload queues (independent edits)                                                                                                       |
| MobX, Redux Toolkit | immutable replacement on selected unobserved workloads: catalog, cart, board, chat, document, settings, form                                                           |
| Valtio              | snapshots for catalog, cart, settings and `uploadScan`; explicit `ref` for the shared buffer in `packets`                                                              |

StatemanJS details:

- Addresses: forms, upload queues, settings, catalog, cart and document. The
  document uses `updateFields` for its two fields.
- `get(path)`: dictionary, board, chat, Map and Set filters, and the telemetry
  dashboard. Chat reads the first ID and the last 20 messages by path. The Map
  and Set workload reads a key, membership, size and the timestamp by path,
  without copying the collections.
- Catalog and cart pair both draft writes and address writes with root and
  branch snapshots. The branch read takes all items and, for the cart, the
  coupon. The filter still visits every item.
- `uploadScan` needs a total, so `sumBy` keeps it incrementally. Its result is
  checked against the same independent full scan.
- The typed-array copy made by `slice` is inside the timer.

Rules for every method:

- Setup includes construction of atoms, addresses and derived values.
- No hand-maintained index or aggregate is supplied.
- Every method must produce the same application results, field notifications
  and final state.
- Raw references, snapshots and split atoms have different ownership and
  history semantics.

### Holdout scoring (full runs)

Each full run saves `ranking.json`, computed separately for Node and Chrome.

1. A cycle is the sum of the six frame times in one round.
2. **Calibration.** For each library and profile, the method with the lowest
   median cycle in rounds 1–3 is selected.
3. **Score.** The median cycle of the selected method in rounds 4–6 is the
   profile's score.
4. **Sum.** The scores of all profiles are added, one cycle per profile.
5. **Geometric index.** The mean of log ratios to TanStack, with equal weight
   per profile. TanStack = 1; lower is faster.

A method that won calibration counts even if it is slower in rounds 4–6.

| View                      | What changes                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------- |
| Calibration winner        | The default view: all profiles, selected methods.                                                 |
| Including setup           | Construction and subscription are added within each scored round before the median. Same methods. |
| Previous profile scope    | Only profiles where every library's default `live` method ran.                                    |
| Diagnostic: `get()` only  | StatemanJS forced to `version`, other libraries to their default method.                          |
| Diagnostic: `live()` only | StatemanJS forced to `live`, other libraries to their default method.                             |

- The diagnostic views count only profiles that all seven libraries completed
  in the chosen engine. In full reports they also use rounds 4–6 only.
- Quick runs have no holdout ranking; the diagnostic views use their single
  round.
- The sum is dominated by a few large profiles in which other libraries grow
  much faster than StatemanJS. Read it with the per-profile places and the
  sections at the top of the report, which show the sum without those
  profiles.

## Result files

| File                | Content                                                                                                                      |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `node.json`         | Node timing samples, environment (Node, V8, architecture, OS, CPU), library versions, SHA-256 hashes of the benchmark inputs |
| `chrome.json`       | Chrome timing blocks, Chrome version, hash of the browser bundle                                                             |
| `stress.json`       | Large-array results                                                                                                          |
| `capabilities.json` | Application guarantees, API operation timings, hashes of their sources                                                       |
| `contracts.json`    | Guarantee probes and the storage matrix                                                                                      |
| `ranking.json`      | Holdout scoring; full runs only                                                                                              |
| `index.html`        | Standalone report                                                                                                            |

The hashed inputs in `node.json` are the benchmark sources (`run.cjs`,
`scenario.cjs`, `methods.cjs`, `fixtures.cjs`, `upload-fixtures.cjs`,
`stores.cjs`, `versions.cjs`), `pnpm-lock.yaml` and the built core.

For an automated consumer, `capabilities.workflows[case].samples[library]` has
one record per independent store and round:

| Field                                                    | Meaning                                                                    |
| -------------------------------------------------------- | -------------------------------------------------------------------------- |
| `wrong`, `missing`, `extra`, `inconsistent`, `afterStop` | All zero for a correct synchronous trace.                                  |
| `delivered`                                              | Notifications delivered before unsubscribe.                                |
| `history`, `inputIsolated`, `publicProtected`            | Whether the specific saved value survived each probe.                      |
| `rollback`                                               | The value survived the failed edit and no callback ran during the failure. |
| `abortMode`                                              | Where the exception occurred: `draft` or `beforeSet`.                      |
| `ms`                                                     | Time of 128 publications.                                                  |

A final balance alone cannot show that observers saw a coherent transfer.
Compare only the fields that matter for your application.

## Report

Each successful run writes `index.html` beside the JSON. Open it directly in a
browser. A full run under `benchmark-results/` also updates `latest.html`;
[the report page](report.html) links to it. A quick run is a smoke check and
leaves `latest.html` alone.

The top of the report is computed by `summary.cjs` from the result files at
render time; nothing in it is typed into the template. It is not saved as a
separate file, and the other JSON formats are unchanged.

| Section                                  | Content                                                                                                                                                                                                                                                   |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Guarantees                               | Library × guarantee matrix from `capabilities.json` and `contracts.json`, with the rule for each column. Where the case read and the default read disagree, the cell shows both. Rollback that only means "the error came before the write" is marked so. |
| Among libraries with the same guarantees | Libraries that pass the first four columns, compared with StatemanJS in Node and Chrome: profiles won by each, median, lowest and highest time ratio, and every profile the other library wins.                                                           |
| Cost of protection                       | StatemanJS against the fastest library that misses one of those guarantees, per profile: ratio and absolute difference in ms per cycle, grouped by size rank within the workload.                                                                         |
| Where the others collapse                | Profiles where the median rival, or only some rivals, need more than 10 times the StatemanJS cycle, with the distance to the fastest library.                                                                                                             |
| Sum over profiles and places             | The holdout sum with the share contributed by the collapse profiles, the sum and rank without them, and how often each library took each place.                                                                                                           |

The last three sections and the comparison need `ranking.json` and
`capabilities.json`; a quick run shows the matrix and a note instead. The
engine selector above the cost section applies to it and the sections below.

The panels follow:

| Panel                  | Content                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------- |
| Application guarantees | The three cases: timing and probe results, then notification delivery. Opens first when present.        |
| API operations         | StatemanJS operation timings, with a filter.                                                            |
| Time and memory        | Overall score, then per-profile comparison in Node or Chrome, values by round and skipped combinations. |
| Protection and types   | Guarantee probes and the storage matrix.                                                                |
| Large array            | StatemanJS large-array results.                                                                         |

- Frame times are summed within each round. The chart shows the median and
  each round's value.
- The timing panel shows both StatemanJS read methods for every profile.
- The method table shows the calibration and score medians separately.
- The report lists the profiles included in the overall score.

## Limitations

- Compare profiles only on the same machine.
- Framework rendering, adversarial security, long-duration stability and
  cross-engine stability are not tested.
- The large array phase measures StatemanJS alone.
- The storage matrix checks one representative value per type. Successful
  storage alone does not prove isolation from outside changes.
- Older reports may differ:
    - eight-profile Chrome reports have a different workload mix and clock
      resolution;
    - older files may have fewer recorded `get()` lanes.
- The Chrome phase refuses to run if the benchmark inputs changed after the
  Node phase, because it checks the hashes in `node.json`.
