import { ChangeDelivery, type Paths } from "./changeDelivery";
import { flushScheduledComputed, pendingWave } from "./computedScheduler";
import type { SubscriptionCb, SubscriptionOptions } from "./entities";
import { hasNativeGetter } from "./graphSource";
import { UpdateGeneration } from "./updateGeneration";

type Schedule = () => void;
type Group = { jobs: Schedule[]; wave: number };
let joins: WeakSet<Schedule> | undefined;
export function markJoin(job: Schedule) {
    (joins ??= new WeakSet()).add(job);
}
export function isJoin<T>(callback: SubscriptionCb<T>): boolean {
    return joins?.has(callback as Schedule) ?? false;
}

const eligible = new WeakMap<object, SubscriptionCb<never>>();
const groups = new WeakMap<object, Group | null>();
const recent = new WeakMap<Schedule, WeakRef<Group>>();

function groupFor(snapshot: readonly object[]): Group | null {
    const first = eligible.get(snapshot[0]) as Schedule | undefined;
    if (!first) return null;
    const previous = recent.get(first)?.deref();
    let same =
        previous !== undefined && previous.jobs.length === snapshot.length;
    for (let i = 1; i < snapshot.length; i++) {
        const job = eligible.get(snapshot[i]);
        if (!job) return null;
        if (same && job !== previous!.jobs[i]) same = false;
    }
    if (same) return previous!;
    const jobs: Schedule[] = Object.setPrototypeOf([], null);
    for (let i = 0; i < snapshot.length; i++)
        jobs[i] = eligible.get(snapshot[i]) as Schedule;
    const group = { jobs, wave: -1 };
    if (typeof WeakRef !== "undefined") recent.set(first, new WeakRef(group));
    return group;
}
/** Preserve registrations, but enqueue identical ordered sets of native jobs once per wave. */
export class ComputedFanout<T> extends ChangeDelivery<T> {
    subscribeJoin(
        source: object,
        callback: SubscriptionCb<T>,
        options?: SubscriptionOptions<T>,
    ) {
        return super.subscribe(
            callback,
            options,
            hasNativeGetter(source, this.read) && isJoin(callback)
                ? eligible
                : undefined,
        );
    }

    protected deliver(paths: Paths) {
        if (this.tracksPaths || this.listeners.size < 2)
            return super.deliver(paths);
        const snapshot = (this.ordered ??= Array.from(this.listeners));
        let group = groups.get(snapshot);
        if (group === undefined) {
            group = groupFor(snapshot);
            groups.set(snapshot, group);
        }
        if (!group) return super.deliver(paths);

        // A source read can fail, edit another state, or change membership reentrantly.
        const generation = UpdateGeneration.current;
        this.notify(snapshot[0]);
        if (
            this.ordered === snapshot &&
            generation === UpdateGeneration.current
        ) {
            if (group.wave !== pendingWave) {
                for (let i = 1; i < group.jobs.length; i++) group.jobs[i]();
                group.wave = pendingWave;
            }
        } else {
            for (let i = 1; i < snapshot.length; i++)
                if (snapshot[i].active) this.notify(snapshot[i]);
        }
        flushScheduledComputed();
    }
}
