const { chromium } = require("playwright-core");
const assert = require("node:assert/strict"),
    path = require("node:path"),
    fs = require("node:fs"),
    { pathToFileURL } = require("node:url");

// Expected values below are recomputed from the result files with their own
// rules, not with benchmark/summary.cjs, so a wrong summary cannot confirm itself.
const SUBJECT = "StatemanJS";
const ratioText = (value) =>
    new Intl.NumberFormat("en-US", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
    }).format(value) + "×";
function middle(values) {
    const s = values.toSorted((a, b) => a - b),
        m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
function expectedMatrix(caps, contracts) {
    const both = (a, b) => (a && b ? "yes" : !a && !b ? "no" : "partial");
    return Object.fromEntries(
        Object.keys(contracts.versions).map((lib) => {
            const trials = Object.values(caps.workflows).flatMap(
                (w) => w.samples[lib],
            );
            const every = (key) => trials.every((t) => t[key]);
            const probe = contracts.guarantees[lib];
            const faults = Object.values(caps.workflows).some((w) =>
                w.samples[lib].some(
                    (t) =>
                        t.missing ||
                        t.extra ||
                        t.inconsistent ||
                        t.wrong ||
                        t.afterStop,
                ),
            );
            return [
                lib,
                [
                    both(every("inputIsolated"), probe.afterExternal === 1),
                    both(
                        every("publicProtected"),
                        probe.afterPublicWrite === 3,
                    ),
                    !every("rollback")
                        ? "no"
                        : trials.every((t) => t.abortMode === "draft")
                          ? "yes"
                          : "partial",
                    faults ? "no" : "yes",
                    both(
                        every("history"),
                        probe.previousAfterCommit === probe.afterExternal,
                    ),
                    probe.typedAfterWrite === 2 ? "yes" : "no",
                    probe.liveAfterCommit === undefined
                        ? undefined
                        : probe.liveAfterCommit === 3
                          ? "yes"
                          : "no",
                ],
            ];
        }),
    );
}
async function bodyRows(page, selector) {
    return page
        .locator(selector + " tbody tr")
        .evaluateAll((rows) =>
            rows.map((row) => [...row.cells].map((c) => c.textContent)),
        );
}
async function checkSummary(page, caps, contracts, ranking) {
    const matrix = expectedMatrix(caps, contracts);
    const libs = Object.keys(matrix);
    assert.equal(libs.length, 7);
    const shown = await page
        .locator("#guaranteeMatrix tbody tr")
        .evaluateAll((rows) =>
            rows.map((row) => [
                row.cells[0].textContent,
                [...row.cells].slice(1).map((c) => c.dataset.pass),
            ]),
        );
    assert.deepEqual(Object.fromEntries(shown), matrix);
    assert.deepEqual(
        shown.map(([lib]) => lib),
        libs,
    );
    const core = (lib) => matrix[lib].slice(0, 4).every((v) => v === "yes");
    assert.ok(core(SUBJECT));
    const peers = libs.filter((lib) => lib !== SUBJECT && core(lib));
    const others = libs.filter((lib) => !core(lib));
    if (!ranking) {
        assert.ok(!(await page.locator("#speed").isVisible()));
        assert.ok(await page.locator("#speedMissing").isVisible());
        return "guarantee matrix (speed sections need a full run)";
    }
    const engines = ["Node", "Chrome"];
    const ms = (engine, key, lib) => ranking[engine].profiles[key][lib].ms;
    const keys = Object.keys(ranking.Node.profiles);
    const peerRows = await bodyRows(page, "#peerTable");
    const losses = new Set();
    for (const engine of engines)
        for (const peer of peers) {
            const ratios = keys.map(
                (k) => ms(engine, k, peer) / ms(engine, k, SUBJECT),
            );
            keys.forEach((k, i) => {
                if (ratios[i] < 1) losses.add(k);
            });
            assert.deepEqual(
                peerRows.find((r) => r[0] === engine && r[1] === peer),
                [
                    engine,
                    peer,
                    String(keys.length),
                    String(ratios.filter((r) => r > 1).length),
                    String(ratios.filter((r) => r < 1).length),
                    ratioText(middle(ratios)),
                    ratioText(Math.min(...ratios)),
                    ratioText(Math.max(...ratios)),
                ],
            );
        }
    assert.deepEqual(
        (await bodyRows(page, "#peerLosses")).map((r) => r[0]).sort(),
        [...losses].sort(),
    );
    for (const engine of engines) {
        await page.locator("#summaryEngine").selectOption(engine);
        const groups = await bodyRows(page, "#costGroups");
        assert.equal(
            groups.reduce((n, r) => n + Number(r[1]), 0),
            keys.length,
        );
        assert.equal(
            groups.reduce((n, r) => n + Number(r[2]), 0),
            keys.filter(
                (k) =>
                    ms(engine, k, SUBJECT) <
                    Math.min(...others.map((lib) => ms(engine, k, lib))),
            ).length,
        );
        const costRows = [];
        for (const box of await page.locator("#costProfiles details").all())
            costRows.push(
                ...(await box
                    .locator("tbody tr")
                    .evaluateAll((rows) =>
                        rows.map((row) => row.cells[0].textContent),
                    )),
            );
        assert.deepEqual(costRows.toSorted(), keys.toSorted());
        const rivals = libs.filter((lib) => lib !== SUBJECT);
        const typical = [],
            some = [];
        for (const k of keys) {
            const own = ms(engine, k, SUBJECT);
            const times = rivals.map((lib) => ms(engine, k, lib));
            if (middle(times) / own > 10) typical.push(k);
            else if (Math.max(...times) / own > 10) some.push(k);
        }
        for (const [id, expected] of [
            ["#collapseTypical", typical],
            ["#collapseSome", some],
        ])
            assert.deepEqual(
                (await bodyRows(page, id)).map((r) => r[0]).sort(),
                expected.sort(),
            );
        const sums = await bodyRows(page, "#sumTable");
        const pretty = new Intl.NumberFormat("en-US", {
            maximumFractionDigits: 3,
        });
        assert.deepEqual(
            sums.map((r) => [r[0], r[1]]),
            ranking[engine].all.map((r) => [r.library, pretty.format(r.ms)]),
        );
        for (const row of sums) {
            const places = row.slice(5, 5 + libs.length).map(Number);
            assert.equal(
                places.reduce((a, b) => a + b, 0),
                keys.length,
            );
            assert.equal(
                places[0],
                keys.filter((k) =>
                    libs.every(
                        (lib) => ms(engine, k, row[0]) <= ms(engine, k, lib),
                    ),
                ).length,
            );
        }
    }
    await page.locator("#summaryEngine").selectOption("Node");
    return "guarantee matrix, peer, cost, collapse and sum sections";
}
(async () => {
    assert.ok(process.argv.length > 2, "Pass a benchmark result directory");
    const browser = await chromium.launch({
        channel: "chrome",
        chromiumSandbox: true,
    });
    try {
        for (const dir of process.argv.slice(2)) {
            const page = await browser.newPage();
            const errors = [];
            page.on("pageerror", (e) => errors.push(String(e)));
            const caps = JSON.parse(
                fs.readFileSync(path.join(dir, "capabilities.json")),
            );
            const node = JSON.parse(
                fs.readFileSync(path.join(dir, "node.json")),
            );
            const html = fs.readFileSync(path.join(dir, "index.html"), "utf8");
            assert.doesNotMatch(html, /[\u0400-\u04ff]/, "Cyrillic in report");
            await page.goto(
                pathToFileURL(path.resolve(dir, "index.html")).href,
            );
            const ranking =
                node.hashes["methods.cjs"] && node.rounds === 6
                    ? JSON.parse(
                          fs.readFileSync(path.join(dir, "ranking.json")),
                      )
                    : null;
            const summaryChecks = await checkSummary(
                page,
                caps,
                JSON.parse(fs.readFileSync(path.join(dir, "contracts.json"))),
                ranking,
            );
            assert.ok(await page.locator("#cases").isVisible());
            assert.equal(
                await page.locator("#caseResults tbody tr").count(),
                7,
            );
            const pretty = new Intl.NumberFormat("en-US", {
                maximumFractionDigits: 3,
            });
            const cases = Object.entries(caps.workflows);
            for (const [id, wf] of cases) {
                await page.locator("#caseId").selectOption(id);
                const grid = page.locator("#caseResults table");
                for (const [name, rounds] of Object.entries(wf.samples)) {
                    const cells = grid
                        .locator("tbody tr")
                        .filter({
                            has: page.getByRole("rowheader", {
                                name,
                                exact: true,
                            }),
                        })
                        .locator("td");
                    const times = rounds.map((r) => r.ms).sort((a, b) => a - b);
                    assert.equal(
                        await cells.nth(0).textContent(),
                        pretty.format(times[3]),
                    );
                    for (const [offset, key] of [
                        "delivered",
                        "missing",
                        "extra",
                        "inconsistent",
                        "wrong",
                        "afterStop",
                    ].entries()) {
                        assert.equal(
                            await page
                                .locator("#caseTrace tr")
                                .filter({
                                    has: page.getByRole("rowheader", {
                                        name,
                                        exact: true,
                                    }),
                                })
                                .locator("td")
                                .nth(offset)
                                .textContent(),
                            String(Math.max(...rounds.map((r) => r[key]))),
                        );
                    }
                }
            }
            await page.getByRole("button", { name: "API operations" }).click();
            assert.equal(
                await page.locator("#apiResults tbody tr").count(),
                caps.operations.length,
            );
            await page.locator("#apiFilter").fill("sumBy");
            assert.equal(
                await page.locator("#apiResults tbody tr").count(),
                caps.operations.filter((o) => o.label.includes("sumBy")).length,
            );
            await page.getByRole("button", { name: "Time and memory" }).click();
            await page.locator("#overall > summary").click();
            const overall = page.locator("#overallMode");
            if (node.hashes["methods.cjs"] && node.rounds === 6) {
                assert.equal(await overall.inputValue(), "all");
                const ranking = JSON.parse(
                    fs.readFileSync(path.join(dir, "ranking.json")),
                );
                for (const engine of ["Chrome", "Node"]) {
                    await page.locator("#engine").selectOption(engine);
                    for (const mode of ["all", "withSetup", "previousScope"]) {
                        await overall.selectOption(mode);
                        const grid = page.locator("#overallTable tbody tr");
                        for (const [i, r] of ranking[engine][mode].entries()) {
                            assert.deepEqual(
                                await grid
                                    .nth(i)
                                    .locator("th,td")
                                    .allTextContents(),
                                [
                                    r.library,
                                    pretty.format(r.ms),
                                    r.index === null
                                        ? "—"
                                        : pretty.format(r.index),
                                ],
                            );
                        }
                    }
                }
                await overall.selectOption("all");
                await page.locator("#scenario").selectOption("uploadEta");
                assert.equal(
                    await page.locator("#methodList tbody tr").count(),
                    7,
                );
                await overall.selectOption("version");
            }
            assert.equal(await overall.inputValue(), "version");
            assert.equal(
                await page.locator("#overallTable tbody tr").count(),
                7,
            );
            const keys = Object.keys(node.scenarios).filter((k) =>
                node.scenarios[k].samples.every((s) =>
                    Object.keys(node.versions).every(
                        (l) =>
                            s[
                                l +
                                    "/" +
                                    (l === "StatemanJS" ? "version" : "live")
                            ]?.frames,
                    ),
                ),
            );
            assert.equal(
                await page.locator("#included").textContent(),
                keys.join(", "),
            );
            await page.locator("#overallMode").selectOption("live");
            await page.locator("#engine").selectOption("Chrome");
            await page
                .getByRole("button", { name: "Protection and types" })
                .click();
            assert.equal(await page.locator("#types tbody tr").count(), 43);
            await page.setViewportSize({ width: 375, height: 760 });
            await page
                .getByRole("button", { name: "Application guarantees" })
                .click();
            assert.ok(
                await page.evaluate(
                    () => document.documentElement.scrollWidth <= innerWidth,
                ),
            );
            assert.deepEqual(errors, []);
            await page.close();
            console.log(
                dir,
                caps.operations.length +
                    " operations, 21 case rows, " +
                    keys.length +
                    " common profiles verified; " +
                    summaryChecks,
            );
        }
    } finally {
        await browser.close();
    }
})().catch((e) => {
    console.error(e);
    process.exitCode = 1;
});
