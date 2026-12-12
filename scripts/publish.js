const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const getModuleNames = require("./getModuleNames");

async function publish() {
    const [moduleName, mode, ...extra] = process.argv.slice(2);
    if (
        !(await getModuleNames()).includes(moduleName) ||
        extra.length ||
        !["--dry-run", "--publish"].includes(mode)
    ) {
        throw new Error(
            "Specify a package and either --dry-run or --publish after preparing the release.",
        );
    }
    const root = path.resolve(__dirname, "..");
    const release = require(
        path.join(root, "src/statemanjs/package.json"),
    ).version;
    const pkg = require(path.join(root, "src", moduleName, "package.json"));
    const directory = path.join(root, "packages", "release-" + release);
    const filename =
        pkg.name.slice(1).replace("/", "-") + "-" + pkg.version + ".tgz";
    const archive = path.join(directory, filename);
    const hashes = JSON.parse(
        fs.readFileSync(path.join(directory, "sha256.json")),
    );
    const digest = createHash("sha256")
        .update(fs.readFileSync(archive))
        .digest("hex");
    if (digest !== hashes[filename])
        throw new Error("Archive checksum mismatch: " + filename);
    const args = [
        "publish",
        archive,
        "--access",
        "public",
        "--registry=https://registry.npmjs.org",
    ];
    if (mode === "--dry-run") args.push("--dry-run");
    execFileSync("npm", args, { stdio: "inherit" });
}

publish().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
