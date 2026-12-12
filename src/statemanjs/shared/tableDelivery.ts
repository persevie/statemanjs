import { flushScheduledComputed } from "./computedScheduler";

export type CellAddress = number | string;

type Registration<T> = {
    callback: (value: T) => void;
    order: number;
    active: boolean;
    address?: CellAddress;
};

type Bucket<T> = Registration<T> | Set<Registration<T>>;

function appendBucket<T>(listeners: Registration<T>[], bucket: Bucket<T>) {
    if (bucket instanceof Set) {
        for (const entry of bucket) listeners.push(entry);
    } else listeners.push(bucket);
}

function ignorePublication() {
    // There are currently no listeners.
}

/** A table publishes root changes and exact physical cell addresses synchronously. */
export class TableDelivery<T> {
    private readonly roots = new Set<Registration<T>>();
    private readonly cells = new Map<CellAddress, Bucket<T>>();
    private orderedRoots?: Registration<T>[];
    private nextOrder = 0;

    constructor(private readonly value: T) {}

    // Updates consult this flag before allocating the set of changed cells.
    tracksPaths = false;

    publish: (touched: Set<CellAddress> | null) => void = ignorePublication;

    subscribe(callback: (value: T) => void, address?: CellAddress) {
        const entry = {
            callback,
            address,
            order: this.nextOrder++,
            active: true,
        };
        if (address === undefined) {
            this.roots.add(entry);
            this.orderedRoots = undefined;
            if (!this.cells.size && this.roots.size <= 2) this.bindRoots();
        } else {
            this.tracksPaths = true;
            const bucket = this.cells.get(address);
            if (!bucket) this.cells.set(address, entry);
            else if (bucket instanceof Set) bucket.add(entry);
            else this.cells.set(address, new Set([bucket, entry]));
            this.publish = this.publishMany;
        }
        return () => this.remove(entry);
    }

    private remove(entry: Registration<T>) {
        if (!entry.active) return;
        entry.active = false;
        if (entry.address === undefined) {
            this.roots.delete(entry);
            this.orderedRoots = undefined;
            if (!this.cells.size && this.roots.size <= 1) this.bindRoots();
        } else {
            const bucket = this.cells.get(entry.address)!;
            if (bucket instanceof Set) {
                bucket.delete(entry);
                if (bucket.size === 1)
                    this.cells.set(
                        entry.address,
                        bucket.values().next().value!,
                    );
            } else this.cells.delete(entry.address);
            this.tracksPaths = this.cells.size !== 0;
            if (!this.tracksPaths) this.bindRoots();
        }
    }

    private bindRoots() {
        if (this.roots.size !== 1) {
            this.publish = this.roots.size
                ? this.publishMany
                : ignorePublication;
            return;
        }
        const entry = this.roots.values().next().value!;
        const callback = entry.callback,
            value = this.value;
        this.publish = () => {
            try {
                callback(value);
            } catch {
                this.failed(entry);
            }
            flushScheduledComputed();
        };
    }

    private failed(entry: Registration<T>) {
        this.remove(entry);
        console.warn(
            "StatemanJS removed a subscription whose callback or condition threw.",
        );
    }

    private publishMany(touched: Set<CellAddress> | null) {
        let listeners: Registration<T>[];
        if (!this.cells.size)
            listeners = this.orderedRoots ??= Array.from(this.roots);
        else {
            listeners = Array.from(this.roots);
            if (touched) {
                for (const key of touched) {
                    const bucket = this.cells.get(key);
                    if (bucket) appendBucket(listeners, bucket);
                }
            } else {
                for (const bucket of this.cells.values())
                    appendBucket(listeners, bucket);
            }
            if (listeners.length > 1)
                listeners.sort((a, b) => a.order - b.order);
        }
        for (const entry of listeners) {
            if (!entry.active) continue;
            const callback = entry.callback;
            try {
                callback(this.value);
            } catch {
                this.failed(entry);
            }
        }
        flushScheduledComputed();
    }
}
