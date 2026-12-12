const { names } = require("./stores.cjs");
function versionFor(name) {
    const id = {
        StatemanJS: "../packages/statemanjs",
        TanStack: "@tanstack/store",
        Zustand: "zustand",
        ReduxToolkit: "@reduxjs/toolkit",
        Jotai: "jotai",
        MobX: "mobx",
        Valtio: "valtio",
    }[name];
    return require(id + "/package.json").version;
}

exports.versions = Object.fromEntries(
    names.map((name) => [name, versionFor(name)]),
);
