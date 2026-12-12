import { createApp, h, nextTick } from "vue";
import { useStatemanjs } from "../index";
import { createState } from "../../statemanjs/index";

function mountCounter(notifyCondition?: (value: number) => boolean) {
    const store = createState(0);
    const host = document.createElement("div");
    const app = createApp({
        setup() {
            const count = useStatemanjs(store, { notifyCondition });
            return () =>
                h("div", [
                    h("button", { onClick: () => store.set(store.get() + 1) }),
                    h("p", "Count: " + count.value),
                ]);
        },
    });
    app.mount(host);
    return { app, host };
}

test.each([
    { name: "each write", condition: undefined, first: "Count: 1" },
    {
        name: "only value two",
        condition: (n: number) => n === 2,
        first: "Count: 0",
    },
])("counter view observes $name", async ({ condition, first }) => {
    const { app, host } = mountCounter(condition);
    try {
        expect(host.textContent).toBe("Count: 0");
        host.querySelector("button")!.click();
        await nextTick();
        expect(host.textContent).toBe(first);
        host.querySelector("button")!.click();
        await nextTick();
        expect(host.textContent).toBe("Count: 2");
    } finally {
        app.unmount();
    }
});

test("it should work outside of Vue component scope", () => {
    const countState = createState(42);

    // Calling useStatemanjs outside of setup() - getCurrentScope() will return undefined
    const state = useStatemanjs(countState);

    expect(state.value).toBe(42);

    // Update state
    countState.set(100);

    // State ref should still have initial value since no subscription was created
    expect(state.value).toBe(42);
});

test("in-place updates to an object refresh the template and release the subscription", async () => {
    const s = createState({ profile: { name: "a" } });
    const host = document.createElement("div");
    const app = createApp({
        setup() {
            const value = useStatemanjs(s);
            return () => h("p", value.value.profile.name);
        },
    });
    app.mount(host);
    s.update((d) => {
        d.profile.name = "b";
    });
    await nextTick();
    expect(host.textContent).toBe("b");
    app.unmount();
    expect(s.getActiveSubscribersCount()).toBe(0);
});

test("server renders observe prefetched data without retaining the shared store", async () => {
    const { createSSRApp, h, onServerPrefetch } = await import("vue");
    const { renderToString } = await import("vue/server-renderer");
    const store = createState(0);
    for (let count = 1; count <= 3; count++) {
        const app = createSSRApp({
            setup() {
                const state = useStatemanjs(store);
                onServerPrefetch(async () => {
                    await Promise.resolve();
                    store.set(count);
                });
                return () => h("b", String(state.value));
            },
        });
        expect(await renderToString(app)).toBe(`<b>${count}</b>`);
        expect(store.getActiveSubscribersCount()).toBe(0);
    }
});

test("failed server rendering and stopped client effect scopes leave no subscribers", async () => {
    const { createSSRApp, effectScope } = await import("vue");
    const { renderToString } = await import("vue/server-renderer");
    const store = createState("initial");
    const app = createSSRApp({
        setup() {
            const state = useStatemanjs(store);
            state.value = "local";
            expect(state.value).toBe("local");
            expect(store.get()).toBe("initial");
            return () => {
                throw Error("cancel render");
            };
        },
    });
    app.config.warnHandler = () => {};
    await expect(renderToString(app)).rejects.toThrow("cancel render");
    expect(store.getActiveSubscribersCount()).toBe(0);
    const scope = effectScope();
    const ref = scope.run(() => useStatemanjs(store))!;
    store.set("changed");
    expect(ref.value).toBe("changed");
    scope.stop();
    expect(store.getActiveSubscribersCount()).toBe(0);
});

test("README examples: counter, selector and notifyCondition", async () => {
    const counterState = createState(0);
    const cart = createState({ quantity: 1, note: "" });
    const host = document.createElement("div");
    const app = createApp({
        setup() {
            const count = useStatemanjs(counterState);
            const quantity = useStatemanjs(
                cart.createSelector((state) => state.quantity),
            );
            const evenCount = useStatemanjs(counterState, {
                notifyCondition: (value) => value % 2 === 0,
            });
            const increment = () => counterState.set(counterState.get() + 1);
            return () =>
                h("div", [
                    h("button", { onClick: increment }),
                    h(
                        "p",
                        `Clicked ${count.value} times, even ${evenCount.value}, quantity ${quantity.value}`,
                    ),
                ]);
        },
    });
    app.mount(host);
    host.querySelector("button")!.click();
    await nextTick();
    expect(host.querySelector("p")!.textContent).toBe(
        "Clicked 1 times, even 0, quantity 1",
    );
    host.querySelector("button")!.click();
    cart.update((draft) => {
        draft.quantity = 3;
    });
    await nextTick();
    expect(host.querySelector("p")!.textContent).toBe(
        "Clicked 2 times, even 2, quantity 3",
    );
    app.unmount();
    expect(counterState.getActiveSubscribersCount()).toBe(0);
});
