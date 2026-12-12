/* eslint-disable @typescript-eslint/no-explicit-any -- internal native backing types vary by node. */
import { ChangeDelivery, type Paths } from "../shared/changeDelivery";
import type {
    SubscriptionCb,
    SubscriptionOptions,
    SyncCallback,
} from "../shared/entities";
import type {
    AddressAt,
    AddressKey,
    AddressPath,
    AddressValue,
    AddressWrite,
    StateAddress,
    StateScalar,
    StateSnapshot,
} from "../api/ownedStateAPI";
import type { StateView } from "../api/stateView";
import { opaqueSources, UpdateGeneration } from "../shared/updateGeneration";
import {
    cloneBacking,
    hasKnownDenseSlots,
    indexedViewOf,
    isFrozenOwnedData,
    OwnedGraph,
    OwnedNode,
    copyOwned,
    equalBuffers,
} from "../shared/ownedGraph";
import {
    expireRootDraft,
    ownedBacking,
    resetArrayReader,
    viewValue,
    WriteScope,
} from "./ownedViews";
import {
    addressPath,
    OwnedAddresses,
    ownAddressField,
    resolveAddress,
    type AddressField,
    type ObservedLocation,
} from "./ownedAddresses";
import { DictionaryHistory, RowOverlay } from "./dictionaryHistory";
import { OwnedArrayAppend } from "./ownedArrayAppend";
import { OwnedFieldEdit } from "./ownedFieldEdit";
import { OwnedRecordEdits } from "./ownedRecordEdits";
import { ArrayCapture, OwnedSnapshot } from "./ownedSnapshot";
import { OwnedPaths } from "./ownedPaths";
import { OwnedSum, OwnedSums } from "./ownedSum";
import { callFunction, uncurry } from "../shared/nativeCalls";

const promiseThen = uncurry(Promise.prototype.then);

// What the store is doing when application code calls one of its writes.
const IDLE = 0;
// Application code runs inside a write: an update or field-edit callback,
// or the acquisition of a value passed to `set`.
const EDITING = 1;
// The store notifies its subscribers, conditions and address listeners.
const DELIVERING = 2;
type Phase = typeof IDLE | typeof EDITING | typeof DELIVERING;

// One outer write lets subscribers publish at most this many writes in a
// row, counted until the store is quiet again: a subscriber loop.
const MAX_SUBSCRIBER_WRITES = 100;

// The publication of a write made by a subscriber of this store. It
// keeps the values of its own version until the delivery in progress ends.
type Publication = {
    root: boolean;
    paths: Paths;
    hasValue: boolean;
    value: unknown;
    // Address observers and their values, in pairs.
    addresses: unknown[];
};

// Subscriber writes of one chain; dropped when the store is quiet again.
type Nesting = {
    publications: Publication[];
    // The publication a subscriber write fills while it commits.
    capturing: Publication | undefined;
    publishing: boolean;
    // Subscriber writes published in this chain.
    count: number;
};

// `pin` when no delivery holds a version.
const NO_PIN: unique symbol = Symbol();

function sameSequence(
    left: Iterable<any>,
    right: Iterable<any>,
    compare = Object.is,
) {
    const other = right[Symbol.iterator]();
    for (const value of left) {
        const next = other.next();
        if (next.done || !compare(value, next.value)) return false;
    }
    return other.next().done === true;
}

export function unchanged(node: OwnedNode, staged: any) {
    const before = node.data;
    if (node.kind === "array") {
        if (before.length !== staged.length) return false;
        const hadFirst = Object.hasOwn(before, "0");
        const hasFirst = Object.hasOwn(staged, "0");
        if (
            hadFirst !== hasFirst ||
            (hadFirst && !Object.is(before[0], staged[0]))
        )
            return false;
        if (hasKnownDenseSlots(before) && hasKnownDenseSlots(staged)) {
            for (let i = 1; i < before.length; i++)
                if (!Object.is(before[i], staged[i])) return false;
            return true;
        }
    }
    switch (node.kind) {
        case "map":
            return (
                before.size === staged.size &&
                sameSequence(
                    before,
                    staged,
                    (a, b) => Object.is(a[0], b[0]) && Object.is(a[1], b[1]),
                )
            );
        case "set":
            return before.size === staged.size && sameSequence(before, staged);
        case "date":
            return Object.is(before.getTime(), staged.getTime());
        case "buffer":
            return equalBuffers(before, staged);
        default: {
            const keys = Reflect.ownKeys(before);
            const afterKeys = Reflect.ownKeys(staged);
            return (
                keys.length === afterKeys.length &&
                keys.every((key, index) => {
                    if (key !== afterKeys[index]) return false;
                    const a = Object.getOwnPropertyDescriptor(before, key)!;
                    const b = Object.getOwnPropertyDescriptor(staged, key)!;
                    return (
                        a.enumerable === b.enumerable &&
                        Object.is(a.value, b.value)
                    );
                })
            );
        }
    }
}

function scalar(value: unknown): value is StateScalar {
    return (
        value === null ||
        (typeof value !== "object" && typeof value !== "function")
    );
}

function checkField(
    field: AddressField | undefined,
    value: unknown,
): asserts field is AddressField {
    if (!field || !scalar(field.node.data[field.key]) || !scalar(value))
        throw new TypeError(
            "Address writes require an existing own scalar field and a scalar value",
        );
}

function checkSync(result: unknown) {
    if (
        ((typeof result === "object" && result !== null) ||
            typeof result === "function") &&
        typeof (result as { then?: unknown }).then === "function"
    ) {
        try {
            promiseThen(result as Promise<unknown>, undefined, () => {});
        } catch {
            /* A foreign thenable is never called. */
        }
        throw new TypeError("update callbacks must finish synchronously");
    }
}

export class OwnedStateCore<T> {
    declare private history: DictionaryHistory | RowOverlay | undefined;
    // Own keys of the root backing. Both history seeds need exactly one.
    // Scalar publications keep the key set; `publish` forgets the count.
    declare private rootKeys: number | undefined;
    declare private skippedKeys: Set<PropertyKey> | undefined;
    declare private rowEdit: OwnedNode | true | undefined;
    declare private skippedRows: Set<OwnedNode> | undefined;
    declare private recordEdit: OwnedRecordEdits | undefined;
    declare private branches: WeakMap<OwnedNode, unknown> | undefined;
    declare private arrayCapture: ArrayCapture | undefined;

    declare readonly graph: OwnedGraph;
    declare revision: number;
    declare private trackingGeneration: boolean;
    declare private phase: Phase;
    // Subscriber writes since the store was last quiet. Two fields
    // keep the store shape small on the hot path.
    declare private nesting: Nesting | undefined;
    // The version a delivery sends once a subscriber has written.
    declare private pin: unknown;
    declare private value: unknown;
    declare private readonly batch: boolean;
    declare private readonly delivery: ChangeDelivery<StateView<T>>;
    declare private sums: OwnedSums | undefined;
    declare private addresses: OwnedAddresses | undefined;
    declare private filteredPaths: OwnedPaths | undefined;
    declare private snapshotReader: OwnedSnapshot | undefined;
    declare private addressFields:
        | WeakMap<object, () => AddressField | undefined>
        | undefined;
    declare private addressLocations: WeakMap<object, AddressField> | undefined;

    constructor(value: T, batch: boolean) {
        // Plain assignments: the prototype is null, so no setter intercepts
        // them. Every field is assigned here, so every core
        // keeps one shape.
        this.history = undefined;
        this.rootKeys = undefined;
        this.skippedKeys = undefined;
        this.rowEdit = undefined;
        this.skippedRows = undefined;
        this.recordEdit = undefined;
        this.branches = undefined;
        this.arrayCapture = undefined;
        this.graph = new OwnedGraph();
        this.revision = 0;
        this.trackingGeneration = false;
        this.phase = IDLE;
        this.nesting = undefined;
        this.pin = NO_PIN;
        this.batch = batch;
        this.sums = undefined;
        this.addresses = undefined;
        this.filteredPaths = undefined;
        this.snapshotReader = undefined;
        this.addressFields = undefined;
        this.addressLocations = undefined;
        this.value = this.graph.acquireInitial(value);
        this.delivery = new ChangeDelivery(
            () => this.published(),
            batch,
            undefined,
            batch ? (deliver) => this.delivering(deliver) : undefined,
        );
    }

    live(): StateView<T> {
        return viewValue(this.value);
    }

    get(): StateSnapshot<T>;
    get<const Path extends AddressPath>(
        ...path: Path
    ): StateSnapshot<AddressValue<T, Path>> | undefined;
    get(...path: AddressKey[]): unknown {
        if (!path.length) return this.snapshot();
        return this.versionOf(resolveAddress(this.value, addressPath(path)));
    }

    private versionOf(selected: unknown): unknown {
        if (!(selected instanceof OwnedNode)) return selected;
        if (selected === this.value) return this.snapshot();
        // Published scalar record backings are already historical values.
        if (selected.kind === "record" && isFrozenOwnedData(selected.data))
            return selected.data;
        const clean = OwnedSnapshot.cleanVersion(selected);
        if (clean !== undefined) return clean;
        const cached = this.branches?.get(selected);
        if (cached !== undefined) return cached;
        if (selected.kind !== "record" && !selected.bytes) {
            const published = this.snapshotReader?.publishedBranch(
                selected,
                this.revision,
            );
            if (published !== undefined) return published;
        }
        let version: unknown;
        if (selected.kind === "array") {
            if (this.arrayCapture?.source !== selected)
                this.arrayCapture = new ArrayCapture(selected);
            version = this.arrayCapture.read(this.revision, this.rowEdit);
        } else version = OwnedSnapshot.capture(selected);
        (this.branches ??= new WeakMap()).set(selected, version);
        return version;
    }

    sumReader(parts: AddressKey[]) {
        const key = parts[parts.length - 1];
        if (
            typeof key !== "string" &&
            typeof key !== "number" &&
            typeof key !== "symbol"
        )
            throw new TypeError("sumBy requires a field name");
        parts.length--;
        const path = parts.length ? addressPath(parts) : [];
        const sum = new OwnedSum(key);
        const tracked =
            typeof WeakRef === "function" &&
            typeof FinalizationRegistry === "function";
        if (tracked) (this.sums ??= new OwnedSums()).add(sum);
        return () => sum.read(resolveAddress(this.value, path), tracked);
    }

    private seedableRoot(root: OwnedNode) {
        this.rootKeys ??=
            root.kind === "record" ? Reflect.ownKeys(root.data).length : 0;
        return this.rootKeys === 1;
    }

    private snapshot(): StateSnapshot<T> {
        if (!(this.value instanceof OwnedNode))
            return this.value as StateSnapshot<T>;
        if (this.history?.revision === this.revision)
            return this.history.root as StateSnapshot<T>;
        const edit = this.recordEdit;
        const row = this.rowEdit;
        if (row instanceof OwnedNode && this.history) {
            const rows = this.skippedRows;
            rows?.add(row);
            this.skippedRows = undefined;
            const next = this.history.updateRows(
                rows ?? [row],
                this.revision,
                (v) => this.versionOf(v),
            );
            if (next) {
                this.history = next;
                return next.root as StateSnapshot<T>;
            }
        }
        if (
            row instanceof OwnedNode &&
            !this.history &&
            this.seedableRoot(this.value)
        ) {
            const previous = this.snapshotReader?.cachedAt(this.revision - 1);
            if (previous !== undefined) {
                this.history = RowOverlay.seed(
                    this.value,
                    previous,
                    row,
                    this.revision,
                    (v) => this.versionOf(v),
                );
                if (this.history) return this.history.root as StateSnapshot<T>;
            }
        }
        if (edit && this.history) {
            const keys = edit.keys();
            const skipped = this.skippedKeys;
            if (skipped)
                for (const key of keys) {
                    skipped.delete(key);
                    skipped.add(key);
                }
            this.skippedKeys = undefined;
            const next = this.history.advance(
                skipped ?? keys,
                this.revision,
                (v) => this.versionOf(v),
            );
            if (next) {
                this.history = next;
                return next.root as StateSnapshot<T>;
            }
        }
        this.snapshotReader ??= new OwnedSnapshot(true);
        const snapshot = this.snapshotReader.read(
            this.value,
            this.revision,
            row,
        ) as StateSnapshot<T>;
        if (edit || row)
            this.history = this.seedableRoot(this.value)
                ? DictionaryHistory.seed(
                      this.value,
                      edit?.node,
                      this.revision,
                      snapshot as Record<PropertyKey, unknown>,
                  )
                : undefined;
        this.recordEdit = undefined;
        this.rowEdit = undefined;
        return snapshot;
    }

    at<const Path extends AddressPath>(...path: Path): AddressAt<T, Path>;
    at(...path: AddressKey[]): StateAddress<unknown> {
        const bound = addressPath(path);
        const parents = bound.slice(0, -1);
        const key = bound[bound.length - 1];
        let observed: ObservedLocation | undefined;
        const locate = () => {
            const known =
                observed?.field ?? this.addressLocations?.get(address);
            if (known) return known;
            const field = ownAddressField(
                resolveAddress(this.value, parents),
                key,
            );
            if (field) {
                if (observed?.count) observed.field = field;
                else
                    (this.addressLocations ??= new WeakMap()).set(
                        address,
                        field,
                    );
            }
            return field;
        };
        const address: StateAddress<unknown> = {
            set: (value) => this.writeField(locate, value),
            subscribe: (listener) => {
                this.addresses ??= new OwnedAddresses(
                    this.batch,
                    (deliver) => this.delivering(deliver),
                    (value) =>
                        value !== null && typeof value === "object"
                            ? this.versionOf(value)
                            : value,
                );
                return this.addresses.subscribe(
                    this.value,
                    bound,
                    (value: unknown) =>
                        listener(
                            value !== null && typeof value === "object"
                                ? this.versionOf(value)
                                : value,
                        ),
                    (observed ??= { count: 0 }),
                );
            },
        };
        (this.addressFields ??= new WeakMap()).set(address, locate);
        return Object.freeze(address);
    }

    private writeField(
        locate: () => AddressField | undefined,
        value: StateScalar,
    ): boolean {
        if (this.phase !== IDLE)
            return this.nested(this.writeField, locate, value);
        // No application code runs before the publication.
        this.phase = DELIVERING;
        try {
            const field = locate();
            checkField(field, value);
            const { node, key } = field;
            if (Object.is(node.data[key], value)) return false;
            let paths: Paths = null;
            if (this.delivery.tracksPaths) {
                paths = this.pathsFor(field, true);
            }
            if (isFrozenOwnedData(node.data)) {
                const staged = cloneBacking(node);
                staged[key] = value;
                node.data = staged;
            } else {
                node.data[key] = value;
            }
            this.sums?.changed(node);
            this.snapshotReader?.scalarChanged(node, key);
            // Address values are taken before any listener can write.
            this.addresses?.publishField(this.value, field, value);
            this.publishRow(paths, node);
            this.addresses?.flush();
            return true;
        } finally {
            this.finish();
        }
    }

    updateFields<Result>(edit: SyncCallback<AddressWrite, Result>): boolean {
        if (this.phase !== IDLE) return this.nested(this.updateFields, edit);
        this.phase = EDITING;
        const scope = new WriteScope();
        let active = true;
        let firstEdit: AddressField | undefined;
        const write: AddressWrite = (address, value) => {
            if (!active) throw new TypeError("The address writer has expired");
            const locate = this.addressFields?.get(address);
            if (!locate)
                throw new TypeError("Expected an address of this owned state");
            const field = locate();
            checkField(field, value);
            const current = ownedBacking(field.node, scope);
            if (!Object.is(current[field.key], value)) {
                scope.writable(field.node)[field.key] = value;
                firstEdit ??= field;
            }
        };
        try {
            let paths: Paths;
            let row: OwnedNode | undefined;
            let affected: ReturnType<OwnedAddresses["affected"]>;
            try {
                const result = edit(write);
                active = false;
                checkSync(result);
                this.phase = DELIVERING;
                const changes = scope.changes;
                for (const [node, state] of changes) {
                    if (
                        firstEdit?.node === node &&
                        !Object.is(
                            node.data[firstEdit.key],
                            state[firstEdit.key],
                        )
                    )
                        continue;
                    if (unchanged(node, state)) changes.delete(node);
                }
                if (!changes.size) return false;
                paths = this.pathsFor(scope, true);
                affected = this.addresses?.affected(this.value, changes);
                const only =
                    changes.size === 1
                        ? changes.keys().next().value
                        : undefined;
                if (only?.kind === "record") {
                    row = only;
                    this.snapshotReader?.scalarChanged(row);
                } else {
                    this.snapshotReader?.structureChanged(
                        changes.keys(),
                        undefined,
                        changes,
                    );
                }
                for (const [node, state] of changes) {
                    node.data = state;
                    this.sums?.changed(node);
                }
            } finally {
                active = false;
                firstEdit = undefined;
                scope.close();
            }
            if (affected) this.addresses?.publish(this.value, affected);
            if (row) this.publishRow(paths, row);
            else this.publish(paths);
            this.addresses?.flush();
            return true;
        } finally {
            this.finish();
        }
    }

    copy(): T {
        return copyOwned(this.value);
    }

    trackGeneration() {
        this.trackingGeneration = true;
    }

    subscribe(
        callback: SubscriptionCb<StateView<T>>,
        options?: SubscriptionOptions<StateView<T>>,
    ) {
        return this.delivery.subscribe(callback, options);
    }

    // A batched delivery runs from its own microtask, never inside a write.
    private delivering(deliver: () => void) {
        this.phase = DELIVERING;
        try {
            deliver();
        } finally {
            this.finish();
        }
    }

    unsubscribeAll() {
        this.delivery.clear();
        this.addresses?.clear();
    }

    getActiveSubscribersCount() {
        return this.delivery.count + (this.addresses?.count ?? 0);
    }

    // What a delivery sends: the version it was started for. A subscriber
    // write pins it before committing a newer one.
    private published(): StateSnapshot<T> {
        const pin = this.pin;
        return pin !== NO_PIN ? (pin as StateSnapshot<T>) : this.get();
    }

    // A write made while this store notifies commits at once and returns its
    // result; its publication waits until the delivery in progress ends. The
    // closure-free call keeps write methods from allocating a context.
    private nested(
        write: (a: any, b?: any) => unknown,
        a: unknown,
        b?: unknown,
    ): any {
        if (this.phase === EDITING)
            throw new Error("Cannot write during an update");
        const nesting = (this.nesting ??= {
            publications: [],
            capturing: undefined,
            publishing: false,
            count: 0,
        });
        if (nesting.count >= MAX_SUBSCRIBER_WRITES)
            throw new Error(
                `StatemanJS stopped a subscriber write: subscribers made more than ${MAX_SUBSCRIBER_WRITES} writes in a row. A subscriber probably writes to its store on every notification.`,
            );
        if (this.pin === NO_PIN) this.pin = this.get();
        this.addresses?.pinInFlight();
        const publication: Publication = {
            root: false,
            paths: null,
            hasValue: false,
            value: undefined,
            addresses: [],
        };
        nesting.capturing = publication;
        if (this.addresses) this.addresses.capture = publication.addresses;
        this.phase = IDLE;
        try {
            return callFunction(write, this, a, b);
        } finally {
            this.phase = DELIVERING;
            nesting.capturing = undefined;
            if (this.addresses) this.addresses.capture = undefined;
            if (publication.root || publication.addresses.length) {
                nesting.publications.push(publication);
                nesting.count++;
            }
        }
    }

    private finish() {
        this.phase = IDLE;
        if (this.nesting !== undefined) this.runPublications();
    }

    // Sends the publications of subscriber writes after the delivery that
    // caused them, each with its own version. Writes made by their
    // subscribers append to the same queue.
    private runPublications() {
        const nesting = this.nesting!;
        if (nesting.capturing !== undefined || nesting.publishing) return;
        const publications = nesting.publications;
        nesting.publishing = true;
        this.pin = NO_PIN;
        try {
            for (let index = 0; index < publications.length; index++) {
                const { root, paths, hasValue, value, addresses } =
                    publications[index];
                this.phase = DELIVERING;
                if (hasValue) this.pin = value;
                try {
                    if (root) this.notifySubscribers(paths);
                    if (addresses.length)
                        this.addresses?.deliverCaptured(addresses);
                } finally {
                    this.phase = IDLE;
                    this.pin = NO_PIN;
                }
            }
        } finally {
            publications.length = 0;
            nesting.publishing = false;
            this.endChain();
        }
    }

    // In batch mode a published write is delivered in a new microtask, whose
    // subscribers can write again: the chain lasts until no delivery is
    // scheduled. Without batching nothing is ever scheduled.
    private endChain() {
        if (!this.delivery.scheduled && !this.addresses?.scheduled)
            this.nesting = undefined;
    }

    private publishRow(paths: Paths, row: OwnedNode) {
        const history = this.history;
        if (history && history.revision !== this.revision) {
            if (this.rowEdit instanceof OwnedNode) {
                const skipped = (this.skippedRows ??= new Set());
                skipped.add(this.rowEdit);
                if (skipped.size > 256) {
                    this.history = undefined;
                    this.skippedRows = undefined;
                }
            } else {
                this.history = undefined;
                this.skippedKeys = undefined;
            }
        }
        // Until a dictionary is observed, a scalar edit only requests an eligibility check on read.
        this.rowEdit =
            this.history || this.snapshotReader || this.arrayCapture
                ? row
                : true;
        this.recordEdit = undefined;
        this.deliver(paths);
    }

    private publish(paths: Paths, edit?: OwnedRecordEdits) {
        this.arrayCapture = undefined;
        this.rootKeys = undefined;
        // Evict unusable history only after a structural transaction has committed.
        this.snapshotReader?.discardInvalidatedVersion();
        if (
            !edit ||
            this.history?.node !== edit.node ||
            (this.history.revision !== this.revision && this.rowEdit)
        ) {
            this.history = undefined;
            this.skippedKeys = undefined;
        } else if (this.history.revision !== this.revision && this.recordEdit) {
            const skipped = (this.skippedKeys ??= new Set());
            for (const key of this.recordEdit.keys()) {
                skipped.delete(key);
                skipped.add(key);
                if (skipped.size > 256) {
                    this.history = undefined;
                    this.skippedKeys = undefined;
                    break;
                }
            }
        }
        this.skippedRows = undefined;
        this.rowEdit = undefined;
        this.recordEdit = edit;
        this.deliver(paths);
    }

    private deliver(paths: Paths) {
        this.branches = undefined;
        this.revision++;
        if (this.trackingGeneration || opaqueSources)
            UpdateGeneration.increment();
        const nesting = this.nesting;
        if (nesting !== undefined && nesting.capturing !== undefined)
            return this.capture(nesting.capturing, paths);
        // Checked here so that a write nobody observes stays inlined.
        if (!this.delivery.count) return;
        this.notifySubscribers(paths);
    }

    // A subscriber write: keep this version for its later publication.
    private capture(publication: Publication, paths: Paths) {
        publication.root = true;
        publication.paths = paths;
        if (this.delivery.count) {
            publication.value = this.get();
            publication.hasValue = true;
        }
    }

    private notifySubscribers(paths: Paths) {
        if (!this.delivery.count) return;
        if (paths !== null || this.batch) {
            // A filtered publication only needs a snapshot if a listener matches.
            this.delivery.publish(paths);
            return;
        }
        const value = this.published();
        this.delivery.publishCurrent(paths, value);
    }

    private pathsFor(
        change: WriteScope | AddressField,
        scalarOnly: boolean,
    ): Paths {
        if (!this.delivery.tracksPaths) {
            this.filteredPaths = undefined;
            return null;
        }
        const properties = new Set<string>();
        this.delivery.collectProperties(properties);
        return (this.filteredPaths ??= new OwnedPaths()).changed(
            this.value,
            properties,
            change,
            scalarOnly,
        );
    }

    set(value: T | StateView<T>): boolean {
        if (this.phase !== IDLE) return this.nested(this.set, value);
        this.phase = EDITING;
        try {
            const next = this.graph.acquire(value);
            this.phase = DELIVERING;
            const previous = this.value;
            if (Object.is(next, previous)) return false;
            this.value = next;
            if (previous instanceof OwnedNode) expireRootDraft(previous);
            this.sums?.changed();
            this.filteredPaths = undefined;
            this.addressLocations = undefined;
            this.addresses?.invalidateLocations();
            this.snapshotReader?.invalidate();
            this.addresses?.publish(this.value);
            this.publish(null);
            this.addresses?.flush();
            return true;
        } finally {
            this.finish();
        }
    }

    update<Result>(callback: SyncCallback<T, Result>): boolean {
        if (this.phase !== IDLE) return this.nested(this.update, callback);
        if (!(this.value instanceof OwnedNode))
            throw new TypeError("Use set to replace primitive state");
        this.phase = EDITING;
        const locate = !!(
            this.addresses?.count ||
            this.snapshotReader ||
            this.arrayCapture
        );
        const scope = new WriteScope(locate ? "locate" : "compare");
        try {
            let affected: ReturnType<OwnedAddresses["affected"]>;
            let recordEdit: OwnedRecordEdits | undefined;
            let field: AddressField | undefined;
            try {
                checkSync(callback(scope.viewRoot(this.value) as T));
                this.phase = DELIVERING;
                const edits = scope.pendingEdit;
                if (
                    edits instanceof OwnedFieldEdit &&
                    !this.delivery.tracksPaths &&
                    edits.canApplyInPlace()
                ) {
                    // The only write replaced one scalar slot: commit it like
                    // an address write. Without located observers the
                    // publication stays the one of an ordinary scalar write.
                    const { node } = edits;
                    edits.apply(node.data);
                    if (node.kind === "array") resetArrayReader(node);
                    this.sums?.changed(node);
                    if (locate) field = edits;
                    else affected = this.addresses?.observing(node);
                } else if (
                    edits &&
                    !(edits instanceof OwnedFieldEdit) &&
                    !this.delivery.tracksPaths &&
                    (edits.canApplyInPlace() ||
                        (edits instanceof OwnedArrayAppend &&
                            this.snapshotReader?.canExtendBacking(
                                edits.node,
                                this.revision,
                            )))
                ) {
                    affected = this.commitInPlace(edits);
                    if (edits instanceof OwnedRecordEdits) recordEdit = edits;
                } else return this.commitStaged(scope, edits);
            } finally {
                scope.close();
            }
            this.publishCommit(null, field, affected, recordEdit);
            return true;
        } finally {
            this.finish();
        }
    }

    // A queued structural or byte edit applied to the committed backing.
    private commitInPlace(
        edits: Exclude<WriteScope["pendingEdit"], OwnedFieldEdit | undefined>,
    ) {
        const affected = this.addresses?.observing(edits.node);
        this.filteredPaths = undefined;
        if (edits instanceof OwnedArrayAppend)
            this.snapshotReader?.structureChanged([edits.node], edits.node);
        else this.snapshotReader?.invalidate(edits.node);
        if (
            edits instanceof OwnedRecordEdits &&
            this.history instanceof RowOverlay &&
            this.history.node === edits.node
        )
            this.history.applyStructuralEdit(edits);
        else edits.apply(edits.node.data);
        if (edits.node.kind === "array") resetArrayReader(edits.node);
        this.sums?.changed(edits.node);
        return affected;
    }

    // The general commit of staged backings. Closes the scope before the
    // publication, as the caller's `finally` does for the other paths.
    private commitStaged(
        scope: WriteScope,
        edits: WriteScope["pendingEdit"],
    ): boolean {
        if (edits) scope.materialize();
        scope.prepareCollections();
        const single = scope.knownChange;
        const field = single === true ? undefined : single;
        if (!single)
            for (const [node, state] of scope.changes)
                if (
                    state !== node.data &&
                    !scope.stillMissing(node, state) &&
                    unchanged(node, state)
                )
                    scope.changes.delete(node);
        if (scope.changes.size === 0) return false;
        const paths = this.pathsFor(scope, !!field);
        let affected: ReturnType<OwnedAddresses["affected"]>;
        if (!field) {
            affected = this.addresses?.affected(this.value, scope.changes);
            this.snapshotReader?.structureChanged(
                scope.changes.keys(),
                edits instanceof OwnedArrayAppend ? edits.node : undefined,
                scope.changes,
            );
        }
        scope.commitCollections();
        for (const [node, state] of scope.changes) {
            if (state === node.data) this.snapshotReader?.invalidate(node);
            node.data = state;
            resetArrayReader(node);
            this.sums?.changed(node);
            if (node.kind === "buffer") indexedViewOf(node)?.release();
        }
        scope.close();
        this.publishCommit(paths, field, affected, undefined);
        return true;
    }

    private publishCommit(
        paths: Paths,
        field: AddressField | undefined,
        affected: ReturnType<OwnedAddresses["affected"]>,
        recordEdit: OwnedRecordEdits | undefined,
    ) {
        if (field) {
            this.snapshotReader?.scalarChanged(field.node, field.key);
            this.addresses?.publishField(
                this.value,
                field,
                field.node.data[field.key],
            );
            this.publishRow(paths, field.node);
            this.addresses?.flush();
            return;
        }
        this.addressLocations = undefined;
        if (affected) {
            this.addresses?.invalidateLocations(affected);
            this.addresses?.publish(this.value, affected);
        }
        this.publish(paths, recordEdit);
        this.addresses?.flush();
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(OwnedStateCore.prototype, null);
