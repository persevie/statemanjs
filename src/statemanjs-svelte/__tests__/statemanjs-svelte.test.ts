import { createComputedState, createState } from "../../statemanjs/index";
import { asSvelteStore } from "../index";

test("README example: the first value arrives at once, then every change", () => {
    const counterState = createState(0);
    const count = asSvelteStore(counterState);
    const seen: number[] = [];
    const stop = count.subscribe((value) => seen.push(value));
    expect(seen).toEqual([0]);
    counterState.set(counterState.get() + 1);
    counterState.set(counterState.get() + 1);
    expect(seen).toEqual([0, 1, 2]);
    stop();
});

test("unsubscribing detaches from the store", () => {
    const source = createState(1);
    const seen: number[] = [];
    const stop = asSvelteStore(source).subscribe((value) => seen.push(value));
    expect(source.getActiveSubscribersCount()).toBe(1);
    stop();
    source.set(2);
    expect(seen).toEqual([1]);
    expect(source.getActiveSubscribersCount()).toBe(0);
});

test("a throwing first run removes the subscription and rethrows", () => {
    const source = createState(1);
    const failure = new Error("first run");
    let calls = 0;
    expect(() =>
        asSvelteStore(source).subscribe(() => {
            calls++;
            throw failure;
        }),
    ).toThrow(failure);
    expect(source.getActiveSubscribersCount()).toBe(0);
    source.set(2);
    expect(calls).toBe(1);
});

test("a computed state and a selector deliver their derived values", () => {
    const cart = createState({ quantity: 1, price: 3 });
    const quantity = asSvelteStore(
        cart.createSelector((state) => state.quantity),
    );
    const total = asSvelteStore(
        createComputedState(
            () => cart.get().quantity * cart.get().price,
            [cart],
        ),
    );
    const quantities: number[] = [];
    const totals: number[] = [];
    const stops = [
        quantity.subscribe((value) => quantities.push(value)),
        total.subscribe((value) => totals.push(value)),
    ];
    cart.update((draft) => {
        draft.quantity = 2;
    });
    expect(quantities).toEqual([1, 2]);
    expect(totals).toEqual([3, 6]);
    for (const stop of stops) stop();
    expect(cart.getActiveSubscribersCount()).toBe(0);
});

test("a batched store delivers its latest value after a microtask", async () => {
    const source = createState(1, { batch: true });
    const double = source.createSelector((n) => n * 2);
    const values: number[] = [];
    const doubles: number[] = [];
    const stops = [
        asSvelteStore(source).subscribe((value) => values.push(value)),
        asSvelteStore(double).subscribe((value) => doubles.push(value)),
    ];
    source.set(2);
    source.set(3);
    expect(values).toEqual([1]);
    expect(doubles).toEqual([2]);
    await Promise.resolve();
    expect(values).toEqual([1, 3]);
    expect(doubles).toEqual([2, 6]);
    for (const stop of stops) stop();
    expect(source.getActiveSubscribersCount()).toBe(0);
});
