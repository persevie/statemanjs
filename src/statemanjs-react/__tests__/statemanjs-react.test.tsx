import {
    act,
    cleanup,
    fireEvent,
    getNodeText,
    render,
} from "@testing-library/react";
import React from "react";
import { createState } from "../../statemanjs/index";
import { useStatemanjs } from "../index";

type BaseTestComponentProps = {
    labelOn: string;
    labelOff: string;
};

const isCheckedState = createState(false);

function BaseTestComponent(props: BaseTestComponentProps): React.JSX.Element {
    const { labelOn, labelOff } = props;
    const isChecked = useStatemanjs(isCheckedState);

    const onChange = (): void => {
        isCheckedState.set(!isChecked);
    };

    return (
        <label>
            <input type="checkbox" checked={isChecked} onChange={onChange} />
            {isChecked ? labelOn : labelOff}
        </label>
    );
}

const countState = createState(0);

function UpdateConditionTestComponent(): React.JSX.Element {
    const integerCount = useStatemanjs(countState, {
        notifyCondition: (state) => state == 2,
    });

    const onClick = (): void => {
        countState.set(countState.get() + 1);
    };

    return (
        <>
            <p data-testid="count">{integerCount}</p>;
            <button data-testid="countBtn" onClick={onClick}>
                Inc
            </button>
        </>
    );
}

afterEach(cleanup);

test("it should rerender after click and show the new state value", () => {
    const { queryByLabelText, getByLabelText } = render(
        <BaseTestComponent labelOn="On" labelOff="Off" />,
    );

    expect(queryByLabelText(/off/i)).toBeTruthy();

    fireEvent.click(getByLabelText(/off/i));

    expect(queryByLabelText(/on/i)).toBeTruthy();
});

test("it should only rerender if the state value is 2", () => {
    const { getByTestId } = render(<UpdateConditionTestComponent />);
    const btn = getByTestId("countBtn");

    fireEvent.click(btn);
    expect(getNodeText(getByTestId("count"))).toBe("0");

    fireEvent.click(btn);
    expect(getNodeText(getByTestId("count"))).toBe("2");
});

test("an external update in layout before subscription is reflected in the committed DOM", () => {
    const s = createState({ n: 0 });
    function Counter() {
        const value = useStatemanjs(s);
        React.useLayoutEffect(() => {
            s.update((d) => {
                d.n = 1;
            });
        }, []);
        return <span>{value.n}</span>;
    }
    const result = render(<Counter />);
    expect(result.container.textContent).toBe("1");
    result.unmount();
    expect(s.getActiveSubscribersCount()).toBe(0);
});

test("a scalar address renders only on changes to its value and detaches on unmount", () => {
    const state = createState({ quantity: 1, clock: 0 });
    const quantity = state.at("quantity");
    const source = {
        get: () => state.get("quantity"),
        subscribe: quantity.subscribe,
    };
    let renders = 0;
    function Quantity() {
        renders++;
        return <span>{useStatemanjs(source)}</span>;
    }
    const result = render(<Quantity />);
    const initialRenders = renders;
    expect(result.container.textContent).toBe("1");
    act(() => {
        state.update((draft) => draft.clock++);
    });
    expect(renders).toBe(initialRenders);
    act(() => {
        quantity.set(2);
    });
    expect(result.container.textContent).toBe("2");
    result.unmount();
    expect(state.getActiveSubscribersCount()).toBe(0);
});

describe("README examples", () => {
    afterEach(cleanup);

    test("the counter re-renders on each click", () => {
        const counterState = createState(0);
        function Counter(): React.JSX.Element {
            const count = useStatemanjs(counterState);
            return (
                <button onClick={() => counterState.set(count + 1)}>
                    Clicked {count} times
                </button>
            );
        }
        const { getByRole } = render(<Counter />);
        fireEvent.click(getByRole("button"));
        fireEvent.click(getByRole("button"));
        expect(getByRole("button").textContent).toBe("Clicked 2 times");
    });

    test("a memoized selector re-renders only for its field", () => {
        const cart = createState({ quantity: 1, note: "" });
        let renders = 0;
        function Quantity(): React.JSX.Element {
            const quantity = React.useMemo(
                () => cart.createSelector((state) => state.quantity),
                [],
            );
            const value = useStatemanjs(quantity);
            renders++;
            return <span>{value}</span>;
        }
        const { container } = render(<Quantity />);
        const before = renders;
        act(() => {
            cart.update((draft) => {
                draft.note = "gift";
            });
        });
        expect(renders).toBe(before);
        act(() => {
            cart.update((draft) => {
                draft.quantity = 2;
            });
        });
        expect(container.textContent).toBe("2");
    });

    test("a stable options object filters notifications", () => {
        const counterState = createState(0);
        const evenOnly = {
            notifyCondition: (value: number) => value % 2 === 0,
        };
        function EvenCounter(): React.JSX.Element {
            const count = useStatemanjs(counterState, evenOnly);
            return <p>{count}</p>;
        }
        const { container } = render(<EvenCounter />);
        act(() => {
            counterState.set(1);
        });
        expect(container.textContent).toBe("0");
        act(() => {
            counterState.set(2);
        });
        expect(container.textContent).toBe("2");
    });
});
