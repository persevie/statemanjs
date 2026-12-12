import { createRoot } from "solid-js";
import { createState } from "../../statemanjs/index";
import { useStatemanjs } from "../index";

test("writes inside the owner before mount remain visible and disposal detaches", () => {
    const s = createState(0);
    const owner = createRoot((dispose) => {
        const read = useStatemanjs(s);
        s.set(1);
        return { read, dispose };
    });
    expect(owner.read()).toBe(1);
    owner.dispose();
    expect(s.getActiveSubscribersCount()).toBe(0);
});

test("README examples: counter, selector and notifyCondition", () => {
    const counterState = createState(0);
    const cart = createState({ quantity: 1, note: "" });
    const owner = createRoot((dispose) => ({
        count: useStatemanjs(counterState),
        quantity: useStatemanjs(cart.createSelector((state) => state.quantity)),
        evenCount: useStatemanjs(counterState, {
            notifyCondition: (value) => value % 2 === 0,
        }),
        dispose,
    }));
    counterState.set(counterState.get() + 1);
    expect([owner.count(), owner.evenCount()]).toEqual([1, 0]);
    counterState.set(counterState.get() + 1);
    cart.update((draft) => {
        draft.quantity = 3;
    });
    expect([owner.count(), owner.evenCount(), owner.quantity()]).toEqual([
        2, 2, 3,
    ]);
    owner.dispose();
    expect(counterState.getActiveSubscribersCount()).toBe(0);
});
