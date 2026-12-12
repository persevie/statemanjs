"use strict";
const { eta } = require("./upload-fixtures.cjs");
const forms = ["form", "observedForm"];
const uploads = ["uploadEta", "uploadScan"];
const addresses = [
    ...forms,
    ...uploads,
    "settings",
    "catalog",
    "cart",
    "document",
];
const typed = ["floatIndexed", "bigInt", "pixels"];

function methods(name, id) {
    const modes = ["live"];
    if (name === "Valtio" && id === "packets") modes.push("ref");
    if (name === "StatemanJS") {
        modes.push("version");
        if (addresses.includes(id)) modes.push("address");
        if (typed.includes(id)) modes.push("slice");
        if (
            [
                "dictionary",
                "board",
                "floatChannels",
                "chat",
                "selection",
            ].includes(id)
        )
            modes.push("path");
        if (id === "catalog" || id === "cart")
            modes.push("path", "addressPath");
    }
    if (
        name === "Valtio" &&
        ["catalog", "cart", "settings", "uploadScan"].includes(id)
    )
        modes.push("version");
    if (
        ["TanStack", "Jotai"].includes(name) &&
        [...forms, ...uploads].includes(id)
    )
        modes.push("atoms");
    if (
        ["MobX", "ReduxToolkit"].includes(name) &&
        [
            "catalog",
            "cart",
            "board",
            "chat",
            "document",
            "settings",
            "form",
        ].includes(id)
    )
        modes.push("replace");
    return modes;
}

function readField(get, id, index) {
    if (id === "uploadEta")
        return eta(
            get("files", index, "sent"),
            get("files", index, "info", "size"),
            get("files", index, "bytesPerSecond"),
        );
    const value = get("fields", index, "value");
    return value.length >= 5 && value.includes("@") ? value : "invalid";
}

// One atom per independent row. Reassemble only for the untimed state audit.
function atomRows(name, input, id) {
    const files = uploads.includes(id),
        key = files ? "files" : "fields",
        field = files ? "sent" : "value";
    const source = input[key];
    let atoms, get, set, watch;
    if (name === "TanStack") {
        const { createAtom } = require("@tanstack/store");
        atoms = source.map((row) => createAtom(row));
        get = (i) => atoms[i].get();
        set = (i, row) => atoms[i].set(row);
        watch = (i, fn) =>
            createAtom(() => get(i)[field]).subscribe(fn).unsubscribe;
    } else {
        const { createStore, atom } = require("jotai/vanilla");
        const store = createStore();
        atoms = source.map((row) => atom(row));
        get = (i) => store.get(atoms[i]);
        set = (i, row) => store.set(atoms[i], row);
        watch = (i, fn) =>
            store.sub(
                atom((read) => read(atoms[i])[field]),
                fn,
            );
    }
    const readPath = (_, i, k, sub) =>
        sub === undefined ? get(i)[k] : get(i)[k][sub];
    return {
        read: () => ({ [key]: atoms.map((_, i) => get(i)) }),
        select: (_, path, fn) => watch(path[1], fn),
        readPath,
        change: (event) =>
            set(event.index, { ...get(event.index), [field]: event[field] }),
        readEvent: ({ index }) => {
            if (id !== "uploadScan") return readField(readPath, id, index);
            let sum = 0;
            for (let i = 0; i < atoms.length; i++) sum += get(i).sent;
            return sum;
        },
    };
}
function tune(state, id, mode, size, fixture) {
    if (mode === "slice")
        state.readEvent = (e) =>
            fixture.read({ readings: state.read().readings.slice() }, e);
    if (!["address", "path", "addressPath"].includes(mode)) return;
    const get = state.version;
    state.readPath = get;
    if (id === "selection")
        state.readEvent = ({ key }) =>
            get("counts", { key }) +
            ":" +
            get("selected", { key }) +
            ":" +
            get("selected", "size") +
            ":" +
            get("timestamp").toISOString();
    if (id === "chat")
        state.readEvent = () => {
            let result = get("messages", 0, "id");
            for (let i = size - 20; i < size; i++) {
                const message = get("messages", i);
                if (!message.read) result += message.id + message.text.length;
            }
            return result;
        };
    if (id === "dictionary")
        state.readEvent = ({ add, remove }) =>
            String(get("records", remove) === undefined) +
            ":" +
            get("records", add, "text") +
            ":" +
            get("records", add, "enabled");
    if (id === "board")
        state.readEvent = ({ from, target }) =>
            get("columns", 1 - from, target) +
            ":" +
            get("columns", from, 0) +
            ":" +
            get("columns", 1 - from, "length");
    if (id === "floatChannels")
        state.readEvent = () => fixture.readChannels((i) => get("readings", i));
    if (forms.includes(id) || uploads.includes(id)) {
        const files = uploads.includes(id),
            field = files ? "sent" : "value";
        const cells = Array.from(
            { length: files ? Math.min(size, 128) : size },
            (_, i) => state.point([files ? "files" : "fields", i, field]),
        );
        state.change = (e) => cells[e.index].set(e[field]);
        if (id === "uploadScan")
            state.readEvent = state.sumBy("files", "sent").get;
        else state.readEvent = (e) => readField(get, id, e.index);
    }
    if (id === "settings") {
        const cell = state.point([
            "settings",
            ...Array(size).fill("child"),
            "value",
        ]);
        state.change = (e) => cell.set(e.value);
    }
    if (id === "catalog" || id === "cart") {
        if (mode !== "address") {
            state.readEvent = () =>
                fixture.read(
                    id === "catalog"
                        ? { items: get("items") }
                        : { items: get("items"), coupon: get("coupon") },
                );
            if (mode === "path") return;
        }
        const field = id === "catalog" ? "stock" : "qty";
        const coupon = id === "cart" ? state.point(["coupon"]) : null;
        state.change = (e) => {
            if (e.coupon !== undefined) return coupon.set(e.coupon);
            const cell = state.point(["items", e.index, field]);
            return cell.set(cell.get() + 1);
        };
    }
    if (id === "document") {
        const write = state.group([
            ["document", "text"],
            ["document", "revision"],
        ]);
        state.change = (e) => {
            const text = get("document", "text");
            write([
                text.slice(0, e.offset) + e.text + text.slice(e.offset + 1),
                get("document", "revision") + 1,
            ]);
        };
        state.readEvent = (e) =>
            get("document", "text").slice(
                Math.max(0, e.offset - 8),
                e.offset + 16,
            ) +
            ":" +
            get("document", "revision");
    }
}
module.exports = { methods, tune, atomRows };
