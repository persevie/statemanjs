import { unsubscribeOnce } from "./unsubscribe";
import { SubscriptionCb, SubscriptionOptions } from "./entities";
import { flushScheduledComputed } from "./computedScheduler";

const emptyListeners: readonly never[] = [];

export type Paths = Set<string> | null; // null denotes a root change.
type Listener<T> = {
    active: boolean;
    callback: SubscriptionCb<T>;
    options: SubscriptionOptions<T>;
};

export class ChangeDelivery<T> {
    declare protected listeners: Set<Listener<T>>;
    declare private filtered: number;
    declare protected single: Listener<T> | undefined;
    declare protected ordered: Listener<T>[] | undefined;
    declare private pending: Paths | undefined;
    declare protected read: () => T;
    declare private batch: boolean;
    declare private onEmpty: (() => void) | undefined;
    declare private within: ((deliver: () => void) => void) | undefined;
    constructor(
        read: () => T,
        batch: boolean,
        onEmpty?: () => void,
        // Wraps a whole batched delivery, including the computed flush.
        within?: (deliver: () => void) => void,
    ) {
        // Plain assignments: the prototype is null, so no inherited setter
        // intercepts them.
        this.listeners = new Set();
        this.filtered = 0;
        this.single = undefined;
        this.ordered = undefined;
        this.pending = undefined;
        this.read = read;
        this.batch = batch;
        this.onEmpty = onEmpty;
        this.within = within;
    }

    get tracksPaths() {
        return this.filtered > 0;
    }
    get count() {
        return this.listeners.size;
    }
    get scheduled() {
        return this.pending !== undefined;
    }

    collectProperties(result: Set<string>) {
        for (const listener of this.listeners)
            for (const path of listener.options.properties ?? emptyListeners)
                result.add(path);
    }

    subscribe(
        callback: SubscriptionCb<T>,
        options: SubscriptionOptions<T> = {},
        valueIndependent?: WeakMap<object, SubscriptionCb<never>>,
    ) {
        const properties = options.properties?.slice();
        if (properties) {
            for (const path of properties)
                if (typeof path !== "string")
                    throw new TypeError("Subscription paths must be strings");
        }
        const listener = {
            active: true,
            callback,
            options: { ...options, properties },
        };
        if (
            valueIndependent &&
            !listener.options.notifyCondition &&
            !listener.options.properties?.length
        )
            valueIndependent.set(listener, callback);
        if (listener.options.properties?.length) this.filtered++;
        this.listeners.add(listener);
        this.single =
            this.listeners.size === 1 && !this.filtered ? listener : undefined;
        this.ordered = undefined;
        return unsubscribeOnce(this, listener, this.remove);
    }

    private remove(listener: Listener<T>) {
        if (!this.listeners.delete(listener)) return;
        listener.active = false;
        this.ordered = undefined;
        if (listener.options.properties?.length) this.filtered--;
        this.single =
            this.listeners.size === 1 && !this.filtered
                ? this.listeners.values().next().value
                : undefined;
        if (!this.listeners.size) this.onEmpty?.();
    }

    clear() {
        for (const listener of this.listeners)
            if (!listener.options.protect) this.remove(listener);
    }

    publishCurrent(paths: Paths, value: T) {
        const listener = this.single;
        if (!listener || this.batch) {
            if (this.listeners.size) this.publish(paths);
            return;
        }
        this.notifyCurrent(listener, value);
    }
    private notifyCurrent(listener: Listener<T>, value: T) {
        try {
            if (
                !listener.options.notifyCondition ||
                listener.options.notifyCondition(value)
            )
                listener.callback(value);
        } catch {
            this.removeFailedListener(listener);
        }
        flushScheduledComputed();
    }

    publish(paths: Paths) {
        if (!this.batch) {
            if (this.single) {
                this.notify(this.single);
                flushScheduledComputed();
            } else if (this.listeners.size) this.deliver(paths);
            return;
        }
        if (!this.listeners.size) return;
        if (this.pending !== undefined) {
            if (paths === null) this.pending = null;
            else if (this.pending)
                for (const path of paths) this.pending.add(path);
            return;
        }
        this.pending = paths;
        queueMicrotask(() => {
            const changed = this.pending!;
            this.pending = undefined;
            if (this.within) this.within(() => this.deliver(changed));
            else this.deliver(changed);
        });
    }

    private removeFailedListener(listener: Listener<T>) {
        this.remove(listener);
        console.warn(
            "StatemanJS removed a subscription whose callback or condition threw.",
        );
    }

    protected notify(listener: Listener<T>) {
        try {
            const value = this.read();
            if (
                !listener.options.notifyCondition ||
                listener.options.notifyCondition(value)
            )
                listener.callback(value);
        } catch {
            this.removeFailedListener(listener);
        }
    }

    protected deliver(paths: Paths) {
        if (this.single) {
            this.notify(this.single);
        } else {
            const listeners = (this.ordered ??= Array.from(this.listeners));
            for (const listener of listeners) {
                if (!listener.active) continue;
                const properties = listener.options.properties;
                if (
                    paths &&
                    properties?.length &&
                    !properties.some((path) => paths.has(path))
                )
                    continue;
                this.notify(listener);
            }
        }
        flushScheduledComputed();
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(ChangeDelivery.prototype, null);
