"use strict";

const names = [
    "StatemanJS",
    "TanStack",
    "Zustand",
    "ReduxToolkit",
    "Jotai",
    "MobX",
    "Valtio",
];
/** The wrappers only call public APIs. The workload supplies the actual edit. */
function open(name, input, operation = {}, mode = "standard") {
    const { edit, replace } = operation;
    const immutable = (read, set) =>
        edit ? (payload) => set(replace(read(), payload)) : undefined;

    if (name === "StatemanJS") {
        const { createState } = require("../packages/statemanjs/statemanjs.js");
        const state = createState(
            input,
            mode === "deferred" ? { batch: true } : undefined,
        );
        return {
            read: state.live,
            sumBy: state.sumBy,
            set: state.set,
            version: state.get,
            subscribe: (_select, notify) => state.subscribe(notify),
            select: (selector, path, notify) =>
                path
                    ? state.at(...path).subscribe(notify)
                    : state.createSelector(selector).subscribe(notify),
            derive: (selector) => state.createSelector(selector).get,
            draft: state.update,
            change: edit
                ? (payload) =>
                      state.update((draft) => {
                          edit(draft, payload);
                      })
                : undefined,
            point: (path) => {
                const address = state.at(...path);
                return { ...address, get: () => state.get(...path) };
            },
            group: (paths) => {
                const addresses = paths.map((path) => state.at(...path));
                return (value) =>
                    state.updateFields((write) => {
                        addresses.forEach((address, i) =>
                            write(address, value[i]),
                        );
                    });
            },
        };
    }
    if (name === "TanStack") {
        const { createAtom, batch } = require("@tanstack/store");
        const state = createAtom(input);
        const subscribe = (atom, notify) => atom.subscribe(notify).unsubscribe;
        return {
            read: state.get,
            set: state.set,
            version: state.get,
            change: immutable(state.get, state.set),
            subscribe: (_select, notify) => subscribe(state, notify),
            select: (select, _path, notify) =>
                subscribe(
                    createAtom(() => select(state.get())),
                    notify,
                ),
            derive: (select) => createAtom(() => select(state.get())).get,
            batch,
        };
    }
    if (name === "Zustand") {
        const { createStore } = require("zustand/vanilla");
        const { subscribeWithSelector } = require("zustand/middleware");
        const state = createStore(subscribeWithSelector(() => input));
        const set = (value) => state.setState(value, true);
        return {
            read: state.getState,
            set,
            version: state.getState,
            change: immutable(state.getState, set),
            subscribe: (_select, notify) => state.subscribe(notify),
            select: (select, _path, notify) => state.subscribe(select, notify),
        };
    }
    if (name === "ReduxToolkit") {
        const {
            createSlice,
            configureStore,
            createListenerMiddleware,
            createSelector,
            prepareAutoBatched,
        } = require("@reduxjs/toolkit");
        const slice = createSlice({
            name: "comparison",
            initialState: input,
            reducers: {
                replace:
                    mode === "deferred"
                        ? {
                              prepare: prepareAutoBatched(),
                              reducer: (_draft, action) => action.payload,
                          }
                        : (_draft, action) => action.payload,
                draft(draft, action) {
                    return action.payload(draft);
                },
                change(draft, action) {
                    edit(draft, action.payload);
                },
            },
        });
        const fields =
            mode === "listeners" ? createListenerMiddleware() : undefined;
        const state = configureStore({
            ...(fields && {
                middleware: (defaults) => defaults().prepend(fields.middleware),
            }),
            reducer: slice.reducer,
            ...(mode === "deferred" && {
                enhancers: (getDefault) =>
                    getDefault({ autoBatch: { type: "tick" } }),
            }),
        });
        const set = (value) => state.dispatch(slice.actions.replace(value));
        return {
            read: state.getState,
            set,
            version: state.getState,
            subscribe: (_select, notify) => state.subscribe(notify),
            ...(fields && {
                select: (select, _path, notify) =>
                    fields.startListening({
                        predicate: (_action, current, previous) =>
                            !Object.is(select(current), select(previous)),
                        effect: () => notify(),
                    }),
            }),
            derive: (select) => {
                const selector = createSelector([(state) => state], select);
                return () => selector(state.getState());
            },
            draft: (callback) => state.dispatch(slice.actions.draft(callback)),
            change: edit
                ? mode === "replace"
                    ? immutable(state.getState, set)
                    : (payload) => state.dispatch(slice.actions.change(payload))
                : undefined,
        };
    }
    if (name === "Jotai") {
        const { atom, createStore } = require("jotai/vanilla");
        const root = atom(input);
        const state = createStore();
        const read = () => state.get(root);
        const set = (value) => state.set(root, value);
        const derive = (select) => atom((get) => select(get(root)));
        const batch = atom(null, (_get, setAtom, run) =>
            run((value) => setAtom(root, value)),
        );
        return {
            read,
            set,
            version: read,
            change: immutable(read, set),
            subscribe: (_select, notify) => state.sub(root, notify),
            select: (select, _path, notify) =>
                state.sub(derive(select), notify),
            derive: (select) => {
                const derived = derive(select);
                return () => state.get(derived);
            },
            batch: (run) => state.set(batch, run),
        };
    }
    if (name === "MobX") {
        const {
            observable,
            action,
            reaction,
            computed,
            runInAction,
        } = require("mobx");
        const state =
            mode === "replace"
                ? observable.box(input, { deep: false })
                : observable.box(input);
        const read = () => state.get();
        const set = action((value) => state.set(value));
        return {
            read,
            set,
            subscribe: (select, notify) =>
                reaction(() => select(read()), notify),
            select: (select, _path, notify) =>
                reaction(() => select(read()), notify),
            derive: (select) => {
                // Observe the computed value, as a consumer would, to exercise the cache.
                const value = computed(() => select(read()), {
                    keepAlive: true,
                });
                return () => value.get();
            },
            draft: (callback) => runInAction(() => callback(read())),
            change: edit
                ? action((payload) => edit(read(), payload))
                : undefined,
            batch: (run) => runInAction(() => run(set)),
        };
    }
    if (name === "Valtio") {
        const { proxy, subscribe, snapshot } = require("valtio/vanilla");
        const { subscribeKey } = require("valtio/vanilla/utils");
        const state = proxy({ value: input });
        const read = () => state.value;
        const sync = mode !== "deferred";
        return {
            read,
            set: (value) => {
                state.value = value;
            },
            version: () => snapshot(state).value,
            subscribe: (_select, notify) => subscribe(state, notify, sync),
            select: (_select, path, notify) => {
                const owner = path
                    .slice(0, -1)
                    .reduce((node, key) => node[key], read());
                return subscribeKey(owner, path.at(-1), notify, sync);
            },
            // Valtio intentionally exposes direct mutation in its public API.
            draft: (callback) => callback(read()),
            change: edit ? (payload) => edit(read(), payload) : undefined,
        };
    }
    throw new Error("Unknown benchmark lane " + name);
}

module.exports = { names, open };
