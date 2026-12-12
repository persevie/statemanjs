import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { rolldown } from "rolldown";
import { dts } from "rolldown-plugin-dts";
import getModuleNames from "./getModuleNames.js";

const require = createRequire(import.meta.url);
const names = (await getModuleNames()).sort();
const requested = process.argv[2];
if (requested && !names.includes(requested))
    throw Error("Unknown package: " + requested);
const declarations = await mkdtemp(join(tmpdir(), "stateman-dts-"));
async function buildEntry(name, file, source) {
    const dir = resolve("packages", name);
    const peers = Object.keys(
        require(`../src/${name}/package.json`).peerDependencies ?? {},
    );
    const external = (id) =>
        peers.some((peer) => id === peer || id.startsWith(peer + "/"));
    const onwarn = (warning, log) => {
        if (warning.code === "UNRESOLVED_IMPORT") throw Error(warning.message);
        log(warning);
    };
    const bundle = await rolldown({
        input: resolve("src", name, source + ".ts"),
        external,
        onwarn,
        transform: { target: "es2020" },
    });
    try {
        for (const [format, extension] of [
            ["cjs", ".js"],
            ["es", ".mjs"],
        ]) {
            await bundle.write({
                file: join(dir, file + extension),
                format,
                minify: true,
                sourcemap: true,
            });
        }
    } finally {
        await bundle.close();
    }
    const typesBundle = await rolldown({
        input: { [file]: join(declarations, name, source + ".d.ts") },
        external,
        onwarn,
        plugins: [dts({ dtsOnly: true, generator: "oxc" })],
    });
    try {
        await typesBundle.write({ dir, format: "es" });
    } finally {
        await typesBundle.close();
    }
}

try {
    execFileSync(
        process.execPath,
        [
            join(require.resolve("typescript/package.json"), "../bin/tsc"),
            "-p",
            "tsconfig.build.json",
            "--outDir",
            declarations,
        ],
        { stdio: "inherit" },
    );
    for (const name of requested ? [requested] : names) {
        const dir = join("packages", name);
        await mkdir(dir, { recursive: true });
        await buildEntry(name, name, "index");
        if (name === "statemanjs") {
            await buildEntry(name, "table", "scalarTable");
        }
        await copyFile(
            join("src", name, "package.json"),
            join(dir, "package.json"),
        );
        await copyFile(
            name === "statemanjs"
                ? "README.md"
                : join("src", name, "README.md"),
            join(dir, "README.md"),
        );
        await copyFile("LICENSE", join(dir, "LICENSE"));
        if (name === "statemanjs")
            await copyFile("llms.txt", join(dir, "llms.txt"));
    }
} finally {
    await rm(declarations, { recursive: true, force: true });
}
