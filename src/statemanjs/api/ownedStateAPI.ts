import type { StatemanjsAPI } from "./statemanjsApi";
import type { StateView } from "./stateView";
import type { SyncCallback } from "../shared/entities";

export type AddressKey = PropertyKey | { readonly key: unknown };
export type AddressPath = readonly [AddressKey, ...AddressKey[]];
export type StateScalar =
    | string
    | number
    | bigint
    | boolean
    | symbol
    | null
    | undefined;

type ValueAtKey<T, Key> = T extends unknown ? KeyOfValue<T, Key> : never;

type KeyOfValue<T, Key> = Key extends { readonly key: infer Entry }
    ? T extends ReadonlyMap<infer MapKey, infer Value>
        ? Entry extends MapKey | StateView<MapKey>
            ? Value
            : never
        : T extends ReadonlySet<infer Member>
          ? Entry extends Member | StateView<Member>
              ? boolean
              : never
          : never
    : Key extends keyof T
      ? T[Key]
      : Key extends `${number}`
        ? T extends { readonly [index: number]: infer Value }
            ? Value
            : never
        : never;

export type AddressValue<
    T,
    Path extends readonly AddressKey[],
> = Path extends readonly [infer Key, ...infer Tail extends AddressKey[]]
    ? AddressValue<ValueAtKey<T, Key>, Tail>
    : T;

type WritableSlot<Parent, Key> = Parent extends
    | ArrayBufferView
    | ArrayBuffer
    | Date
    | ReadonlyMap<unknown, unknown>
    | ReadonlySet<unknown>
    ? never
    : Parent extends object
      ? Parent extends readonly unknown[]
          ? Key extends "length"
              ? never
              : Extract<ValueAtKey<Parent, Key>, StateScalar>
          : Extract<ValueAtKey<Parent, Key>, StateScalar>
      : never;

export type AddressAt<T, Path extends AddressPath> = Path extends readonly [
    ...infer Parents extends AddressKey[],
    infer Key extends AddressKey,
]
    ? StateAddress<
          AddressValue<T, Path>,
          WritableSlot<AddressValue<T, Parents>, Key>
      >
    : StateAddress<AddressValue<T, Path>>;

export interface StateAddress<
    T,
    Write extends StateScalar = Extract<T, StateScalar>,
> {
    /** Observe changes at this address and return an unsubscribe function. */
    subscribe(listener: (value: StateView<T> | undefined) => void): () => void;
    /**
     * Atomically replace an existing own scalar field. A call made while the
     * state notifies commits at once; listeners hear of it after the current
     * delivery.
     */
    set: (value: Write) => boolean;
}

export type AddressWrite = <
    T,
    Write extends StateScalar = Extract<T, StateScalar>,
>(
    address: StateAddress<T, Write>,
    value: NoInfer<Write>,
) => void;

export type StateSnapshot<T> = StateView<T>;

type NumericField<Rows> = Rows extends readonly (infer Row)[]
    ? { [K in keyof Row]-?: Row[K] extends number ? K : never }[keyof Row]
    : never;

export interface OwnedStateAPI<T> extends StatemanjsAPI<T> {
    get<const Path extends AddressPath>(
        ...path: Path
    ): StateSnapshot<AddressValue<T, Path>> | undefined;
    /** Return the protected version of the currently committed state. */
    get(): StateSnapshot<T>;
    /** A protected live reference to the current root. */
    live(): StateView<T>;
    /** Sum an own numeric field across record rows at the given array path. */
    sumBy<const Path extends readonly AddressKey[]>(
        ...path: [...Path, NumericField<AddressValue<T, Path>>]
    ): import("./statemanjsComputedAPI").StatemanjsComputedAPI<number>;
    /**
     * Apply scalar address writes in one synchronous transaction. A call made
     * while the state notifies commits at once; listeners hear of it after the
     * current delivery. Writing to this state inside the callback throws.
     */
    updateFields<Result>(edit: SyncCallback<AddressWrite, Result>): boolean;
    at<const Path extends AddressPath>(...path: Path): AddressAt<T, Path>;
}
