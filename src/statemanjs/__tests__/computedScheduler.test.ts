import {
    createComputedSchedule,
    flushScheduledComputed,
} from "../shared/computedScheduler";

test("a later member of this wave can also be scheduled once in the next wave", () => {
    const events: string[] = [];
    const last = createComputedSchedule(() => events.push("last"));
    const middle = createComputedSchedule(() => events.push("middle"));
    const first = createComputedSchedule(() => {
        events.push("first");
        last();
        middle();
        last();
        flushScheduledComputed();
    });
    first();
    middle();
    last();
    flushScheduledComputed();
    expect(events).toEqual(["first", "middle", "last", "last", "middle"]);
    middle();
    flushScheduledComputed();
    expect(events.at(-1)).toBe("middle");
    expect(events).toHaveLength(6);
});
