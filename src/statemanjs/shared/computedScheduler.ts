// A callback can already be waiting in this wave when an earlier callback reschedules it.
// Separate links keep both insertion orders intact until each wave has run.
type ComputedJob = {
    run: () => void;
    next?: ComputedJob;
    alternate?: ComputedJob;
};
let first: ComputedJob | undefined, last: ComputedJob | undefined;
let lane: 0 | 1 = 0,
    flushing = false;
export let pendingWave = 0;
export function createComputedSchedule(run: () => void) {
    // Only the scheduling closure escapes; the links stay private.
    const job: ComputedJob = {
        run,
        next: undefined,
        alternate: undefined,
    };
    return () => {
        // In this wave a queued job either has a successor or is the tail.
        if (job === last) return;
        if (lane === 0) {
            if (job.next) return;
            if (last) last.next = job;
        } else {
            if (job.alternate) return;
            if (last) last.alternate = job;
        }
        if (!last) first = job;
        last = job;
    };
}
export function flushScheduledComputed() {
    if (first && !flushing) drain();
}
function drain() {
    flushing = true;
    try {
        while (first) {
            pendingWave++;
            const wave = lane;
            lane = wave === 0 ? 1 : 0;
            let job: ComputedJob | undefined = first;
            first = last = undefined;
            while (job) {
                const next: ComputedJob | undefined =
                    wave === 0 ? job.next : job.alternate;
                if (wave === 0) job.next = undefined;
                else job.alternate = undefined;
                try {
                    const run = job.run;
                    run();
                } catch {
                    console.warn(
                        "StatemanJS could not refresh a computed subscription. It will retry on the next change.",
                    );
                }
                job = next;
            }
        }
    } finally {
        flushing = false;
    }
}
