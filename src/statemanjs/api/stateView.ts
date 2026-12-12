type NativeTypedArray = ArrayBufferView & {
    readonly [index: number]: number | bigint;
    filter: (...args: never[]) => unknown;
    map: (...args: never[]) => unknown;
};

type ByteBufferView<T> = Readonly<
    Pick<
        T,
        Extract<keyof T, "byteLength" | "maxByteLength" | "resizable" | "slice">
    >
>;

type Visit<T extends NativeTypedArray, Result> = (
    value: T[number],
    index: number,
    array: ReadonlyTypedArray<T>,
) => Result;

type Reduce<T extends NativeTypedArray> = {
    (
        callback: (
            previous: T[number],
            ...item: Parameters<Visit<T, unknown>>
        ) => T[number],
    ): T[number];
    <Result>(
        callback: (
            previous: Result,
            ...item: Parameters<Visit<T, unknown>>
        ) => Result,
        initialValue: Result,
    ): Result;
};

type TypedMutator = "copyWithin" | "fill" | "reverse" | "set" | "sort";
type TypedVisitor =
    | "every"
    | "some"
    | "find"
    | "findLast"
    | "findIndex"
    | "findLastIndex"
    | "filter"
    | "map"
    | "forEach"
    | "reduce"
    | "reduceRight";

type StateSet<T> = Pick<
    ReadonlySet<T>,
    "size" | "has" | "entries" | "keys" | "values" | typeof Symbol.iterator
> & {
    forEach(
        callback: (value: T, key: T, set: StateSet<T>) => void,
        thisArg?: unknown,
    ): void;
};

type ReadonlyTypedArray<T extends NativeTypedArray> = Readonly<
    Omit<T, TypedMutator | TypedVisitor | "buffer" | "subarray">
> & {
    readonly buffer: ByteBufferView<T["buffer"]>;
    subarray(begin?: number, end?: number): ReadonlyTypedArray<T>;
    every(predicate: Visit<T, unknown>, thisArg?: unknown): boolean;
    some(predicate: Visit<T, unknown>, thisArg?: unknown): boolean;
    find(
        predicate: Visit<T, unknown>,
        thisArg?: unknown,
    ): T[number] | undefined;
    findLast(
        predicate: Visit<T, unknown>,
        thisArg?: unknown,
    ): T[number] | undefined;
    findIndex(predicate: Visit<T, unknown>, thisArg?: unknown): number;
    findLastIndex(predicate: Visit<T, unknown>, thisArg?: unknown): number;
    filter(
        predicate: Visit<T, unknown>,
        thisArg?: unknown,
    ): ReturnType<T["filter"]>;
    map(callback: Visit<T, T[number]>, thisArg?: unknown): ReturnType<T["map"]>;
    forEach(callback: Visit<T, void>, thisArg?: unknown): void;
    reduce: Reduce<T>;
    reduceRight: Reduce<T>;
};

/** A read-only state value. Live views follow updates, while snapshots retain a revision. */
export type StateView<T> =
    T extends ReadonlyMap<infer Key, infer Value>
        ? ReadonlyMap<StateView<Key>, StateView<Value>>
        : T extends ReadonlySet<infer Member>
          ? StateSet<StateView<Member>>
          : T extends Date
            ? Readonly<Omit<T, `set${string}`>>
            : T extends ArrayBuffer
              ? ByteBufferView<T>
              : T extends DataView
                ? Readonly<Omit<T, `set${string}` | "buffer">> & {
                      readonly buffer: ByteBufferView<T["buffer"]>;
                  }
                : T extends NativeTypedArray
                  ? ReadonlyTypedArray<T>
                  : T extends (...args: never[]) => unknown
                    ? T
                    : T extends object
                      ? { readonly [Key in keyof T]: StateView<T[Key]> }
                      : T;
