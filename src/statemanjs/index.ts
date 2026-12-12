/* istanbul ignore file */

import { StatemanjsAPI } from "./api/statemanjsApi";
import type { StateView } from "./api/stateView";
import type { OwnedStateAPI } from "./api/ownedStateAPI";
import { StatemanjsComputedAPI } from "./api/statemanjsComputedAPI";
import type {
    ComputedOptions,
    StateOptions,
    SubscriptionOptions,
} from "./shared/entities";
import {
    StatemanjsService,
    StatemanjsComputedService,
} from "./service/statemanjsService";

/** Create privately owned state with synchronous atomic updates. */
export function createState<T>(
    element: T,
    options?: StateOptions,
): OwnedStateAPI<T> {
    if (options && Reflect.ownKeys(options).some((key) => key !== "batch"))
        throw new TypeError("createState accepts only the batch option");
    return new StatemanjsService(element, !!options?.batch);
}

export function createComputedState<T>(
    callback: () => T,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    deps: (StatemanjsAPI<any> | StatemanjsComputedAPI<any>)[],
    options: ComputedOptions<T> = {},
): StatemanjsComputedAPI<T> {
    if (
        Reflect.ownKeys(options).some(
            (key) =>
                key !== "batch" &&
                key !== "defaultComparator" &&
                key !== "customComparator",
        )
    )
        throw new TypeError("Unsupported createComputedState option");
    return new StatemanjsComputedService<T>(callback, deps, { ...options });
}

export type {
    StateView,
    ComputedOptions,
    StateOptions,
    StatemanjsAPI,
    StatemanjsComputedAPI,
    SubscriptionOptions,
};
export type {
    OwnedStateAPI,
    StateAddress,
    StateSnapshot,
    AddressWrite,
    AddressKey,
} from "./api/ownedStateAPI";
