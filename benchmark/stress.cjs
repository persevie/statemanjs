const assert = require("node:assert/strict");
const { createState } = require("../packages/statemanjs");
async function measureLargeStore(size) {
    const store = createState({ rows: [] }, { batch: true });
    let calls = 0;
    store.subscribe(() => {
        calls++;
    });
    const start = performance.now();
    for (let id = 0; id < size; id++) {
        store.update((s) => {
            s.rows.push({ id, value: 0 });
        });
    }
    await Promise.resolve();
    const insertMs = performance.now() - start;
    assert.equal(calls, 1);
    const rows = store.live().rows;
    assert.equal(rows.length, size);
    const scanStart = performance.now();
    assert.ok(rows.every((row, index) => row.id === index && row.value === 0));
    const scanMs = performance.now() - scanStart;
    const middle = Math.floor(size / 2);
    const pointSamplesMs = [];
    for (let trial = 1; trial <= 5; trial++) {
        const pointStart = performance.now();
        for (let i = 0; i < 1000; i++) {
            store.update((s) => {
                s.rows[middle].value++;
            });
        }
        await Promise.resolve();
        pointSamplesMs.push(performance.now() - pointStart);
        assert.equal(rows[middle].value, trial * 1000);
        assert.equal(rows[middle - 1].value, 0);
        assert.equal(calls, trial + 1);
    }
    return {
        size,
        insertMs,
        pointUpdatesPerSample: 1000,
        pointSamplesMs,
        scanMs,
        maxRssKiB: process.resourceUsage().maxRSS,
    };
}

measureLargeStore(Number(process.argv[2])).then((result) =>
    require("node:fs").writeFileSync(
        process.argv[3],
        JSON.stringify(result) + "\n",
    ),
);
