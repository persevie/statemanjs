import { unsubscribeOnce } from "../shared/unsubscribe";
import type { AddressKey } from "../api/ownedStateAPI";
import { OwnedNode, recognizeHandle, weakenOwner } from "../shared/ownedGraph";
import { readByteField } from "./ownedViews";

type Step = string | symbol | { key: unknown };
type Path = readonly Step[];
type Listener = (value: unknown) => void;
export type AddressField = {
    readonly node: OwnedNode;
    readonly key: string | symbol;
};
export type ObservedLocation = { count: number; field?: AddressField };

export function ownAddressField(
    node: unknown,
    key: Step,
): AddressField | undefined {
    if (
        !(node instanceof OwnedNode) ||
        typeof key === "object" ||
        (node.kind !== "record" && node.kind !== "array") ||
        (node.kind === "array" && key === "length") ||
        !Object.hasOwn(node.data, key)
    )
        return;
    // Addresses keep their field owner while a user holds them.
    weakenOwner(node);
    return { node, key };
}

// The store passes its own rest parameter, never a caller-owned path array.
export function addressPath(keys: AddressKey[]): Path {
    if (keys.length === 0) throw new TypeError("Expected a state address");
    for (let i = 0; i < keys.length; i++) {
        const step = keys[i];
        if (typeof step === "string" || typeof step === "symbol") continue;
        if (typeof step === "number") {
            keys[i] = String(step);
            continue;
        }
        const field =
            step && typeof step === "object"
                ? Object.getOwnPropertyDescriptor(step, "key")
                : undefined;
        if (!field || !Object.hasOwn(field, "value"))
            throw new TypeError("Invalid state address segment");
        const key: unknown = field.value;
        if (recognizeHandle(key)?.scope)
            throw new TypeError("Use a live collection key in a state address");
        keys[i] = { key };
    }
    return keys as Step[];
}

type ObservationResolution = {
    locateField: boolean;
    field: AddressField | undefined;
    revisitsRoot: true | undefined;
};

export function resolveAddress(
    root: unknown,
    path: Path,
    dependencies?: Set<OwnedNode>,
    result?: ObservationResolution,
): unknown {
    let value = root;
    for (let index = 0; index < path.length; index++) {
        const step = path[index];
        if (!(value instanceof OwnedNode)) return undefined;
        dependencies?.add(value);
        if (result && index !== 0 && value === root) result.revisitsRoot = true;
        if (typeof step === "object") {
            const handle = recognizeHandle(step.key);
            const key =
                handle?.node?.graph === value.graph ? handle.node : step.key;
            if (value.kind === "map") value = value.data.get(key);
            else if (value.kind === "set") value = value.data.has(key);
            else return undefined;
        } else if (value.kind === "array" || value.kind === "record") {
            if (!Object.hasOwn(value.data, step)) return undefined;
            // The final owner can index the address resolved in this pass.
            if (
                result?.locateField &&
                index + 1 === path.length &&
                (value.kind !== "array" || step !== "length")
            ) {
                weakenOwner(value);
                result.field = { node: value, key: step };
            }
            value = value.data[step];
        } else if (value.bytes) {
            const buffer = value.bytes.buffer;
            if (step === "buffer") {
                value = buffer;
            } else {
                dependencies?.add(buffer);
                value = readByteField(value, step);
            }
        } else if (
            ((value.kind === "map" || value.kind === "set") &&
                step === "size") ||
            (value.kind === "buffer" &&
                (step === "byteLength" ||
                    step === "maxByteLength" ||
                    step === "resizable"))
        ) {
            value = value.data[step];
        } else return undefined;
    }
    return value;
}

// A subscription keeps its path nodes and its value until it is removed.
function holdObserved(nodes: Set<OwnedNode>, value: unknown) {
    for (const node of nodes) weakenOwner(node);
    if (value instanceof OwnedNode) weakenOwner(value);
}

function fieldAt(root: unknown, path: Path) {
    return ownAddressField(
        resolveAddress(root, path.slice(0, -1)),
        path[path.length - 1],
    );
}

// Plain steps record one dependency each. Repeated nodes or native steps can
// decouple the dependency order from the path and need a full refresh.
function observedRecordKey(
    observer: Observation,
    node: OwnedNode,
): Step | undefined {
    if (observer.nodes.size !== observer.path.length) return undefined;
    let index = 0;
    let key: Step | undefined;
    for (const dependency of observer.nodes) {
        if (dependency.kind !== "record" && dependency.kind !== "array")
            return undefined;
        if (dependency === node) key = observer.path[index];
        index++;
    }
    return key;
}

type Observation = {
    readonly path: Path;
    readonly order: number;
    readonly listener: Listener;
    readonly location: ObservedLocation;
    nodes: Set<OwnedNode>;
    revisitsRoot?: true;
    field?: AddressField;
    current: unknown;
    delivered: unknown;
};

export class OwnedAddresses {
    declare private readonly observers: Set<Observation>;
    declare private readonly byNode: WeakMap<
        OwnedNode,
        Observation | Set<Observation>
    >;
    declare private byField:
        | WeakMap<OwnedNode, Map<string | symbol, Set<Observation>>>
        | undefined;
    declare private pending: Set<Observation> | undefined;
    declare private nextOrder: number;
    declare private readonly batch: boolean;
    declare private readonly withinDelivery: (deliver: () => void) => void;
    // Turns an observed value into the version a listener receives.
    declare private readonly version: (value: unknown) => unknown;
    // Observers to notify now: taken before the root delivery, sent after it.
    declare private inFlight: Set<Observation> | Observation | undefined;
    // Values of in-flight observers held when a listener writes.
    declare private pins: Map<Observation, unknown> | undefined;
    // While a subscriber write commits: its observers and values, in pairs.
    declare capture: unknown[] | undefined;

    constructor(
        batch: boolean,
        withinDelivery: (deliver: () => void) => void,
        version: (value: unknown) => unknown,
    ) {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.observers = new Set();
        this.byNode = new WeakMap();
        this.byField = undefined;
        this.pending = undefined;
        this.nextOrder = 0;
        this.batch = batch;
        this.withinDelivery = withinDelivery;
        this.version = version;
        this.inFlight = undefined;
        this.pins = undefined;
        this.capture = undefined;
    }

    get count() {
        return this.observers.size;
    }
    get scheduled() {
        return this.pending !== undefined;
    }

    subscribe(
        root: unknown,
        path: Path,
        listener: Listener,
        location: ObservedLocation,
    ) {
        if (typeof listener !== "function")
            throw new TypeError("Expected an address listener");
        const nodes = new Set<OwnedNode>();
        const resolution: ObservationResolution = {
            locateField: this.byField !== undefined,
            field: undefined,
            revisitsRoot: undefined,
        };
        const value = resolveAddress(root, path, nodes, resolution);
        holdObserved(nodes, value);
        const observer: Observation = {
            path,
            order: this.nextOrder++,
            listener,
            location,
            nodes,
            revisitsRoot: resolution.revisitsRoot,
            current: value,
            delivered: value,
        };
        this.observers.add(observer);
        location.count++;
        for (const node of nodes) this.add(node, observer);
        if (this.byField) this.bindField(observer, resolution.field);
        return unsubscribeOnce(this, observer, this.remove);
    }

    private add(node: OwnedNode, observer: Observation) {
        const current = this.byNode.get(node);
        if (!current) this.byNode.set(node, observer);
        else if (current instanceof Set) current.add(observer);
        else this.byNode.set(node, new Set([current, observer]));
    }

    private detach(node: OwnedNode, observer: Observation) {
        const current = this.byNode.get(node)!;
        if (current instanceof Set) {
            current.delete(observer);
            if (current.size) return;
        }
        this.byNode.delete(node);
        this.byField?.delete(node);
    }

    private remove(observer: Observation) {
        if (!this.observers.delete(observer)) return;
        if (--observer.location.count === 0)
            observer.location.field = undefined;
        this.bindField(observer, undefined);
        for (const node of observer.nodes) this.detach(node, observer);
        observer.nodes.clear();
        observer.current = observer.delivered = undefined;
        this.pending?.delete(observer);
    }

    private bindField(observer: Observation, field: AddressField | undefined) {
        // Only owners that have received a scalar write have a terminal index.
        const fields = field && this.byField?.get(field.node);
        if (!fields) field = undefined;
        const before = observer.field;
        if (before?.node === field?.node && before?.key === field?.key) return;
        const byField = this.byField!;
        if (before) {
            const fields = byField.get(before.node)!;
            const group = fields.get(before.key)!;
            group.delete(observer);
            if (!group.size) fields.delete(before.key);
        }
        observer.field = field;
        if (field && fields) {
            let group = fields.get(field.key);
            if (!group) fields.set(field.key, (group = new Set()));
            group.add(observer);
        }
    }

    clear() {
        for (const observer of this.observers) this.remove(observer);
    }

    observing(node: OwnedNode) {
        const current = this.byNode.get(node);
        if (!current || current instanceof Set) return current;
        const group = new Set([current]);
        this.byNode.set(node, group);
        return group;
    }

    affected(root: unknown, changes: ReadonlyMap<OwnedNode, unknown>) {
        if (
            changes.size === 1 &&
            root instanceof OwnedNode &&
            root.kind === "record" &&
            changes.has(root)
        )
            return this.affectedRecordFields(
                root,
                changes.get(root) as Readonly<Record<string | symbol, unknown>>,
                true,
            );

        let single: Set<Observation> | undefined;
        let result: Set<Observation> | undefined;
        for (const [node, staged] of changes) {
            const group = this.observing(node);
            if (!group?.size) continue;
            if (node.kind === "record") {
                result = this.affectedRecordFields(
                    node,
                    staged as Readonly<Record<string | symbol, unknown>>,
                    node === root,
                    result,
                );
                continue;
            }
            if (!single) {
                single = group;
            } else if (group !== single) {
                result ??= new Set();
                for (const observer of group) result.add(observer);
            }
        }
        // Keep the indexed group intact when combining it with other candidates.
        if (single && result)
            for (const observer of single) result.add(observer);
        return result ?? single;
    }

    private affectedRecordFields(
        node: OwnedNode,
        staged: Readonly<Record<string | symbol, unknown>>,
        root: boolean,
        result?: Set<Observation>,
    ) {
        const group = this.observing(node);
        if (!group) return result;
        let previous: string | symbol | undefined;
        let changed = false;
        for (const observer of group) {
            const key = root
                ? observer.revisitsRoot
                    ? undefined
                    : observer.path[0]
                : observedRecordKey(observer, node);
            if (key === undefined || typeof key === "object") {
                (result ??= new Set()).add(observer);
                continue;
            }
            if (key !== previous) {
                previous = key;
                const existed = Object.hasOwn(node.data, key);
                changed =
                    existed !== Object.hasOwn(staged, key) ||
                    (existed && !Object.is(node.data[key], staged[key]));
            }
            if (changed) (result ??= new Set()).add(observer);
        }
        return result;
    }

    invalidateLocations(candidates: ReadonlySet<Observation> = this.observers) {
        for (const observer of candidates) observer.location.field = undefined;
    }

    private refresh(root: unknown, observer: Observation) {
        if (!this.observers.has(observer)) return false;
        const nodes = new Set<OwnedNode>();
        const result: ObservationResolution = {
            locateField: this.byField !== undefined,
            field: undefined,
            revisitsRoot: undefined,
        };
        const value = resolveAddress(root, observer.path, nodes, result);
        holdObserved(nodes, value);
        observer.revisitsRoot = result.revisitsRoot;
        if (this.byField) this.bindField(observer, result.field);
        for (const node of observer.nodes)
            if (!nodes.has(node)) this.detach(node, observer);
        for (const node of nodes)
            if (!observer.nodes.has(node)) this.add(node, observer);
        observer.nodes = nodes;
        if (Object.is(observer.current, value)) return false;
        observer.current = value;
        return true;
    }

    // Refreshes the candidates against the committed root; `flush` notifies
    // the changed ones after the root delivery.
    publish(
        root: unknown,
        candidates: ReadonlySet<Observation> = this.observers,
    ) {
        if (!this.batch && candidates.size === 1 && !this.capture) {
            const observer = candidates.values().next().value!;
            if (this.refresh(root, observer)) this.inFlight = observer;
            return;
        }
        let changed: Set<Observation> | undefined;
        for (const observer of candidates)
            if (this.refresh(root, observer))
                (changed ??= new Set()).add(observer);
        if (changed) this.prepare(changed);
    }

    publishField(root: unknown, { node, key }: AddressField, value: unknown) {
        let fields = this.byField?.get(node);
        if (!fields) {
            const candidates = this.observing(node);
            if (!candidates?.size) return;
            fields = new Map();
            (this.byField ??= new WeakMap()).set(node, fields);
            for (const observer of candidates) {
                const field = fieldAt(root, observer.path);
                if (field?.node === node) this.bindField(observer, field);
            }
        }
        const observers = fields.get(key);
        if (!observers) return;
        if (!this.batch && observers.size === 1 && !this.capture) {
            const observer = observers.values().next().value!;
            observer.current = value;
            this.inFlight = observer;
            return;
        }
        for (const observer of observers) observer.current = value;
        this.prepare(observers);
    }

    private prepare(changed: Set<Observation>) {
        const capture = this.capture;
        if (capture === undefined) {
            // A batch is delivered later with the values current by then.
            if (this.batch) this.send(changed);
            else this.inFlight = changed;
            return;
        }
        // A subscriber write: keep the values of its version for later.
        for (const observer of changed)
            capture.push(observer, this.version(observer.current));
    }

    // Notifies the observers taken by `publish`, after the root delivery.
    flush() {
        const changed = this.inFlight;
        // A subscriber write never sends the observers of the outer write.
        if (changed === undefined || this.capture) return;
        if (changed instanceof Set) this.deliver(changed);
        else {
            try {
                this.notify(changed);
            } finally {
                this.inFlight = undefined;
                this.pins = undefined;
            }
        }
    }

    // A listener is about to write: hold what the in-flight observers send.
    pinInFlight() {
        const inFlight = this.inFlight;
        if (inFlight === undefined) return;
        const pins = (this.pins ??= new Map());
        for (const observer of inFlight instanceof Set ? inFlight : [inFlight])
            if (!pins.has(observer))
                pins.set(observer, this.version(observer.current));
    }

    // Sends the values a subscriber write kept, in subscription order.
    deliverCaptured(pairs: unknown[]) {
        if (this.batch) {
            const changed = new Set<Observation>();
            for (let i = 0; i < pairs.length; i += 2)
                changed.add(pairs[i] as Observation);
            this.send(changed);
            return;
        }
        const order: number[] = [];
        for (let i = 0; i < pairs.length; i += 2) order.push(i);
        if (order.length > 1)
            order.sort(
                (a, b) =>
                    (pairs[a] as Observation).order -
                    (pairs[b] as Observation).order,
            );
        for (const i of order)
            this.notifyValue(pairs[i] as Observation, pairs[i + 1]);
    }

    private send(changed: Set<Observation>) {
        if (this.pending) {
            for (const observer of changed) this.pending.add(observer);
        } else {
            this.pending = new Set(changed);
            queueMicrotask(() => {
                const pending = this.pending!;
                this.pending = undefined;
                this.inFlight = pending;
                this.withinDelivery(() => this.deliver(pending));
            });
        }
    }

    private deliver(changed: Set<Observation>) {
        try {
            const ordered =
                changed.size < 2
                    ? changed
                    : Array.from(changed).sort((a, b) => a.order - b.order);
            for (const observer of ordered) this.notify(observer);
        } finally {
            this.inFlight = undefined;
            this.pins = undefined;
        }
    }

    private notify(observer: Observation) {
        const pins = this.pins;
        this.notifyValue(
            observer,
            pins?.has(observer) ? pins.get(observer) : observer.current,
        );
    }

    private notifyValue(observer: Observation, value: unknown) {
        if (
            !this.observers.has(observer) ||
            Object.is(observer.delivered, value)
        )
            return;
        try {
            observer.delivered = value;
            observer.listener(value);
        } catch {
            this.remove(observer);
            console.warn(
                "StatemanJS removed a subscription whose callback or condition threw.",
            );
        }
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(OwnedAddresses.prototype, null);
