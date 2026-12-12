import { defineConfig } from "vitest/config";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const suite = process.argv.find((arg) =>
    /^src\/statemanjs(?:-react|-vue|-solid|-svelte)?\/__tests__$/.test(arg),
);
const directory = suite?.split("/").slice(0, 2).join("/") ?? "src";
export default defineConfig({
    resolve: {
        alias: [
            {
                find: /^solid-js$/,
                replacement: require.resolve("solid-js/dist/solid.js"),
            },
            {
                find: /^solid-js\/web$/,
                replacement: require.resolve("solid-js/web/dist/web.js"),
            },
        ],
    },
    test: {
        globals: true,
        environment: directory === "src/statemanjs" ? "node" : "jsdom",
        include: ["src/**/__tests__/**/*.test.{ts,tsx}"],
        coverage: {
            provider: "v8",
            reportsDirectory: directory + "/coverage",
            include: [directory + "/**/*.{ts,tsx}"],
            exclude: ["**/__tests__/**", "**/coverage/**"],
            reporter: ["text", "lcov"],
            thresholds: {
                lines: 70,
                branches: 70,
                functions: 70,
                statements: 70,
            },
        },
    },
});
