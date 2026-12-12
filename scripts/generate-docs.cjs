"use strict";

// Builds CHANGELOG.md and RELEASES.md from the per-version files in releases/.
// With --check it writes nothing and fails when a generated file is stale.
// Both modes also verify the README table of contents and in-page links.
const {
    readFileSync,
    readdirSync,
    writeFileSync,
    existsSync,
} = require("node:fs");
const { join, resolve } = require("node:path");

const root = resolve(__dirname, "..");
const entriesDir = join(root, "releases", "changelog");
const notesDir = join(root, "releases");
const versionFile = /^v(\d+)\.(\d+)\.(\d+)\.md$/;

const versions = (dir) =>
    readdirSync(dir)
        .map((name) => versionFile.exec(name))
        .filter(Boolean)
        .map((match) => ({
            name: match[0].slice(0, -3),
            parts: match.slice(1).map(Number),
        }))
        .sort(
            (a, b) =>
                b.parts[0] - a.parts[0] ||
                b.parts[1] - a.parts[1] ||
                b.parts[2] - a.parts[2],
        );

const read = (path) => readFileSync(path, "utf8").trim();

function changelog() {
    const out = [
        "# Changelog",
        "",
        "All notable changes to this project are documented in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).",
        "",
        "This file is generated from the entries in `releases/changelog/`. Edit the entry and run `pnpm run docs:generate`.",
    ];
    for (const { name } of versions(entriesDir)) {
        let body = read(join(entriesDir, name + ".md"));
        const date = /^Release date: (\d{4}-\d{2}-\d{2})\n/.exec(body + "\n");
        if (date) body = body.slice(date[0].length).trim();
        out.push("", `## [${name}] - ${date ? date[1] : "Unreleased"}`);
        if (existsSync(join(notesDir, name + ".md")))
            out.push(
                "",
                `> Full release notes: [releases/${name}.md](./releases/${name}.md)`,
            );
        out.push("", body);
    }
    return out.join("\n") + "\n";
}

function releases() {
    const out = [
        "# StatemanJS Releases",
        "",
        "Release notes in descending version order. For the list of changes see the [changelog](CHANGELOG.md).",
        "",
        "This file is generated from the notes in `releases/`. Edit the notes and run `pnpm run docs:generate`.",
    ];
    for (const { name } of versions(notesDir))
        out.push("", "---", "", read(join(notesDir, name + ".md")));
    return out.join("\n") + "\n";
}

// GitHub's heading anchor: lowercase, punctuation removed, spaces to hyphens.
const anchor = (title) =>
    title
        .toLowerCase()
        .replace(/[^\p{L}\p{N} _-]/gu, "")
        .replaceAll(" ", "-");

function readmeProblems() {
    const text = readFileSync(join(root, "README.md"), "utf8").replace(
        /^```[\s\S]*?^```/gm,
        "",
    );
    const headings = [...text.matchAll(/^(#{2,6}) (.+)$/gm)].map((match) => ({
        level: match[1].length,
        title: match[2],
    }));
    const anchors = new Set(headings.map(({ title }) => anchor(title)));
    const problems = [];
    for (const [, target] of text.matchAll(/\]\(#([^)]+)\)/g))
        if (!anchors.has(target))
            problems.push("README.md links to a missing heading: #" + target);
    // The table of contents is the list of in-page links before the first section.
    const contents = [
        ...text
            .slice(0, text.search(/^## /m))
            .matchAll(/^- \[(.+)\]\(#(.+)\)$/gm),
    ].map((match) => match[1] + " #" + match[2]);
    const sections = headings
        .filter(({ level }) => level === 2)
        .map(({ title }) => title + " #" + anchor(title));
    if (contents.join("\n") !== sections.join("\n"))
        problems.push(
            "README.md table of contents differs from its sections. Expected:\n" +
                sections
                    .map((entry) => {
                        const [title, target] = entry.split(" #");
                        return `- [${title}](#${target})`;
                    })
                    .join("\n"),
        );
    return problems;
}

const check = process.argv.includes("--check");
let stale = false;
for (const problem of readmeProblems()) {
    console.error(problem);
    stale = true;
}
for (const [file, text] of [
    ["CHANGELOG.md", changelog()],
    ["RELEASES.md", releases()],
]) {
    const path = join(root, file);
    if (check) {
        if (!existsSync(path) || readFileSync(path, "utf8") !== text) {
            console.error(file + " is stale: run `pnpm run docs:generate`");
            stale = true;
        }
    } else writeFileSync(path, text);
}
if (stale) process.exit(1);
console.log(
    check
        ? "Generated documents are current."
        : "Generated CHANGELOG.md and RELEASES.md.",
);
