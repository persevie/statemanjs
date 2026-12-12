import {
    bindTableVisitor,
    directProjectionLimit,
    visitWideRemainder,
} from "./shared/tableProjection";
import { TableDelivery, type CellAddress } from "./shared/tableDelivery";
import { UpdateGeneration } from "./shared/updateGeneration";
import { applyFunction, bindFunction, uncurry } from "./shared/nativeCalls";

export type TableScalar =
    | string
    | number
    | boolean
    | bigint
    | symbol
    | null
    | undefined;
type Field<Row> = Extract<keyof Row, string>;
type FieldValues<Row, Keys extends readonly Field<Row>[]> = {
    -readonly [I in keyof Keys]: Row[Keys[I]];
};

export interface TableColumn<Value> {
    readonly length: number;
    at(index: number): Value | undefined;
    readonly set: (index: number, value: Value) => void;
    /** Sum numbers in logical order. Throws if a cell is not a number. */
    sum(this: [Value] extends [number] ? unknown : never): number;
    /** Copy the current logical order into an independent, writable array. */
    toArray(): Value[];
}

export interface ScalarTable<Row> {
    column<Key extends Field<Row>>(field: Key): TableColumn<Row[Key]>;
    readonly length: number;
    at(index: number): Row | undefined;
    /** Capture the current scalar values in a frozen record. */
    snapshot(index: number): Readonly<Row> | undefined;
    every<const Keys extends readonly [Field<Row>, ...Field<Row>[]]>(
        fields: Keys,
        predicate: (...args: [...FieldValues<Row, Keys>, number]) => unknown,
    ): boolean;
    /**
     * Run edits as one change and return whether any cell or the order changed.
     * If `edit` throws, every cell and the row order return to their state
     * before the call, no listener runs, and the same error is rethrown.
     */
    update(edit: (table: ScalarTable<Row>) => void): boolean;
    rotate(distance?: number): void;
    reorder(positions: ArrayLike<number>): void;
    subscribe(listener: (table: ScalarTable<Row>) => void): () => void;
    subscribeCell(
        index: number,
        field: Field<Row>,
        listener: (table: ScalarTable<Row>) => void,
    ): () => void;
}

function checkScalar(value: unknown): asserts value is TableScalar {
    if (
        (typeof value === "object" && value !== null) ||
        typeof value === "function"
    )
        throw new TypeError("Expected a scalar table value");
}

function sumRange(
    column: TableScalar[],
    order: Uint32Array | undefined,
    begin: number,
    end: number,
    total: number,
): number {
    if (order) {
        for (let i = begin; i < end; i++) {
            const value = column[order[i]];
            if (typeof value !== "number")
                throw new TypeError("Expected a numeric table column");
            total += value;
        }
    } else {
        for (let i = begin; i < end; i++) {
            const value = column[i];
            if (typeof value !== "number")
                throw new TypeError("Expected a numeric table column");
            total += value;
        }
    }
    return total;
}

// Indexed writes to unfilled private slots must never invoke an inherited accessor.
function privateSlots<T>(length: number): T[] {
    const slots = new Array<T>(length);
    Object.setPrototypeOf(slots, null);
    return slots;
}

// Three slots per logged write; a larger buffer is dropped after its update.
const undoCapacity = 3 * 16;

function undoSlots(capacity: number): TableScalar[] {
    const slots = privateSlots<TableScalar>(capacity);
    for (let k = 0; k < capacity; k++) slots[k] = undefined;
    return slots;
}

function importRemainingRows<Row extends object>(
    input: readonly Row[],
    start: number,
    length: number,
    columns: TableScalar[][],
    fieldIndex: Map<string, number>,
) {
    const fieldCount = columns.length;
    for (let i = start; i < length; i++) {
        const row = input[i],
            keys = Reflect.ownKeys(row);
        if (keys.length !== fieldCount)
            throw new TypeError("Unexpected table row shape");
        for (const key of keys) {
            if (typeof key !== "string")
                throw new TypeError("Expected string table field");
            const field = fieldIndex.get(key);
            if (field === undefined) throw new TypeError("Unknown table field");
            const value = row[key as keyof Row];
            checkScalar(value);
            columns[field][i] = value;
        }
    }
}

function importRows<Row extends object>(
    input: readonly Row[],
    length: number,
    columns: TableScalar[][],
    fieldIndex: Map<string, number>,
) {
    const fieldCount = columns.length;
    // A matching prefix has already been validated in the first input row.
    let shape: (string | symbol)[] = [];
    const ordered = privateSlots<TableScalar[]>(fieldCount);
    for (let i = 0; i < length; i++) {
        const row = input[i],
            keys = Reflect.ownKeys(row);
        if (keys.length !== fieldCount)
            throw new TypeError("Unexpected table row shape");
        let field = 0;
        for (; field < shape.length && keys[field] === shape[field]; field++) {
            const value = row[keys[field] as keyof Row];
            checkScalar(value);
            ordered[field][i] = value;
        }
        const different = i > 0 && field < fieldCount;
        for (; field < fieldCount; field++) {
            const key = keys[field];
            if (typeof key !== "string")
                throw new TypeError("Expected string table field");
            const ordinal = fieldIndex.get(key);
            if (ordinal === undefined)
                throw new TypeError("Unknown table field");
            const column = columns[ordinal],
                value = row[key as keyof Row];
            checkScalar(value);
            column[i] = value;
            if (i === 0) ordered[field] = column;
        }
        if (different)
            return importRemainingRows(
                input,
                i + 1,
                length,
                columns,
                fieldIndex,
            );
        if (i === 0) shape = keys;
    }
}

type InputColumn =
    | readonly TableScalar[]
    | (ArrayBufferView & ArrayLike<TableScalar>);
export type TableColumns<C> = {
    [K in keyof C]: K extends symbol ? never : InputColumn;
};
export type ColumnRow<C extends TableColumns<C>> = {
    -readonly [
        K in keyof C as K extends number | string ? `${K}` : never
    ]: C[K][number];
};

const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const typedLength = uncurry(
    Object.getOwnPropertyDescriptor(typedArrayPrototype, "length")!.get!,
);
const typedArrayName = uncurry(
    Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!
        .get!,
);
const typedValues = uncurry(typedArrayPrototype.values);
const weakMapSet = WeakMap.prototype.set;

function hasSmallIntegerElements(column: InputColumn): boolean {
    if (!ArrayBuffer.isView(column)) return false;
    switch (typedArrayName(column)) {
        case "Int8Array":
        case "Uint8Array":
        case "Uint8ClampedArray":
        case "Int16Array":
        case "Uint16Array":
            return true;
        default:
            return false;
    }
}

function columnLength(column: InputColumn): number {
    if (Array.isArray(column)) return column.length;
    if (!ArrayBuffer.isView(column))
        throw new TypeError("Expected an array or typed array column");
    const size: number = typedLength(column);
    // The intrinsic length is also zero for detached or out-of-bounds views.
    if (!size) typedValues(column);
    return size;
}

function importColumns(input: Record<string, InputColumn>) {
    const keys = Reflect.ownKeys(input);
    if (!keys.length) throw new TypeError("Expected at least one table field");
    const fieldIndex = new Map<string, number>();
    const columns = privateSlots<TableScalar[]>(keys.length);
    let length = 0;
    for (let j = 0; j < keys.length; j++) {
        const field = keys[j];
        if (typeof field !== "string")
            throw new TypeError("Expected string table field");
        const source = input[field];
        const size = columnLength(source);
        if (
            !Number.isInteger(size) ||
            size < 0 ||
            size > 0xffffffff ||
            (j > 0 && size !== length)
        )
            throw new RangeError(
                "Expected table columns of equal array length",
            );
        length = size;
        const column = privateSlots<TableScalar>(size);
        // Permit later fractional edits without converting a whole small-integer column.
        if (size && hasSmallIntegerElements(source)) column[0] = null;
        for (let i = 0; i < size; i++) {
            const value = source[i];
            checkScalar(value);
            column[i] = value;
        }
        fieldIndex.set(field, j);
        columns[j] = column;
    }
    return { columns, fieldIndex, length };
}

/** Copy ready scalar columns into an owned table. */
export function createTable<C extends object & TableColumns<C>>(
    columns: C,
): ScalarTable<ColumnRow<C>>;
/** Own a fixed set of scalar rows. Captured rows remain live across order changes. */
// eslint-disable-next-line no-redeclare -- signatures share this public implementation.
export function createTable<
    Key extends string,
    Row extends Record<Key, TableScalar>,
>(
    fields: readonly Key[],
    input: readonly Row[],
): ScalarTable<{ -readonly [K in Key]: Row[K] }>;
// eslint-disable-next-line no-redeclare -- signatures share this public implementation.
export function createTable<
    Key extends string,
    Row extends Record<Key, TableScalar>,
>(
    source: readonly Key[] | Record<string, InputColumn>,
    input?: readonly Row[],
) {
    if (input === undefined) {
        const { columns, fieldIndex, length } = importColumns(
            source as Record<string, InputColumn>,
        );
        return tableView(length, columns, fieldIndex);
    }
    const fields = source as readonly Key[];
    const length = input.length;
    const fieldCount = fields.length;
    if (!fieldCount) throw new TypeError("Expected at least one table field");
    const columns = privateSlots<TableScalar[]>(fieldCount);
    const fieldIndex = new Map<string, number>();
    for (let i = 0; i < fieldCount; i++) {
        const key = fields[i];
        if (typeof key !== "string" || fieldIndex.has(key))
            throw new TypeError("Expected distinct string table fields");
        fieldIndex.set(key, i);
        columns[i] = privateSlots<TableScalar>(length);
    }
    importRows(input, length, columns, fieldIndex);
    return tableView<{ -readonly [K in Key]: Row[K] }>(
        length,
        columns,
        fieldIndex,
    );
}

class SnapshotRecord {
    [key: string]: TableScalar;
    constructor(
        keys: readonly string[],
        columns: TableScalar[][],
        physical: number,
    ) {
        for (let i = 0; i < keys.length; i++)
            this[keys[i]] = columns[i][physical];
    }
}
// Scalar field names can shadow any ordinary Object property.
Object.setPrototypeOf(SnapshotRecord.prototype, null);
Reflect.deleteProperty(SnapshotRecord.prototype, "constructor");
Object.freeze(SnapshotRecord.prototype);

function tableView<Entry extends Record<keyof Entry, TableScalar>>(
    length: number,
    columns: TableScalar[][],
    fieldIndex: Map<string, number>,
): ScalarTable<Entry> {
    function columnIndex(key: string) {
        const i = fieldIndex.get(key);
        if (i === undefined) throw new TypeError("Unknown table field");
        return i;
    }
    let callArguments: TableScalar[] | undefined;
    const handles = privateSlots<Entry>(0);
    let head = 0,
        order: Uint32Array | undefined;
    let contiguousLength = length;
    function slot(index: number) {
        const pos = index + head;
        const logical = pos >= length ? pos - length : pos;
        return order ? order[logical] : logical;
    }
    const locations = new WeakMap<object, number>();
    const registerRow = bindFunction(weakMapSet, locations);
    let lastRow: object | symbol = Symbol();
    let lastIndex = 0;
    function lookupPosition(row: object) {
        if (row === lastRow) return lastIndex;
        const i = locations.get(row);
        if (i === undefined) throw new TypeError("Invalid table row receiver");
        lastRow = row;
        lastIndex = i;
        return i;
    }
    let writing = false;
    let changed = false;
    // A fixed-length table can encode its physical cells as exact numbers within this range.
    const numericCells = Number.isSafeInteger(length * columns.length);
    let paths: Set<CellAddress> | null = null;
    function assertWriting() {
        if (!writing)
            throw new Error(
                "Access is denied. Use 'update' method to do this.",
            );
    }
    function markOrder() {
        changed = true;
        paths?.add("order");
    }
    // The running update logs (field, physical row, previous value) for each
    // effective write so that a throwing callback can be undone. The log keeps
    // a filled prototype-free buffer between updates: own-slot stores stay on
    // the fast path and never reach inherited Array accessors.
    let undo = undoSlots(undoCapacity);
    let undoLength = 0;
    function growUndo() {
        const next = undoSlots(undo.length * 2);
        for (let k = 0; k < undoLength; k++) next[k] = undo[k];
        undo = next;
        return next;
    }
    function forgetUndo() {
        // The log must not retain previous cell values after the update.
        if (undo.length > undoCapacity) undo = undoSlots(undoCapacity);
        else for (let k = 2; k < undoLength; k += 3) undo[k] = undefined;
        undoLength = 0;
    }
    function rollback(startHead: number, startOrder: Uint32Array | undefined) {
        // Replay backwards so a cell written several times regains its first value.
        for (let k = undoLength; k > 0; k -= 3)
            columns[undo[k - 3] as number][undo[k - 2] as number] = undo[k - 1];
        forgetUndo();
        // rotate() only moves head and reorder() always installs a fresh order.
        head = startHead;
        order = startOrder;
        contiguousLength = !head && !order ? length : 0;
        layout.index = head
            ? rotatedIndex
            : order
              ? permutedIndex
              : naturalIndex;
    }
    function physicalIndex(index: number) {
        const relative = Math.trunc(index) || 0;
        const i = relative < 0 ? length + relative : relative;
        if (i < 0 || i >= length) return -1;
        return contiguousLength ? i : slot(i);
    }
    type WriteCell = (index: number, value: TableScalar) => void;
    const writers = privateSlots<WriteCell>(columns.length);
    function fieldDescriptor(
        column: TableScalar[],
        field: number,
    ): PropertyDescriptor {
        const offset = field * length;
        const prefix = field + "/";
        const write = (i: number, value: TableScalar) => {
            const previous = column[i];
            if (previous === value) return;
            column[i] = value;
            const k = undoLength;
            const log = k === undo.length ? growUndo() : undo;
            log[k] = field;
            log[k + 1] = i;
            log[k + 2] = previous;
            undoLength = k + 3;
            changed = true;
            paths?.add(numericCells ? offset + i : prefix + i);
        };
        writers[field] = write;
        return {
            enumerable: true,
            get(this: object) {
                return column[lookupPosition(this)];
            },
            set(this: object, value: unknown) {
                assertWriting();
                checkScalar(value);
                write(lookupPosition(this), value);
            },
        };
    }
    // Every row has the same frozen own accessors. A transparent Proxy supplies
    // a distinct receiver without installing those descriptors on each row.
    // Set the null prototype before installing the own schema accessors.
    const shape = Object.setPrototypeOf({}, null);
    for (const [key, i] of fieldIndex) {
        Object.defineProperty(shape, key, fieldDescriptor(columns[i], i));
    }
    Object.freeze(shape);
    // An ordinary empty handler keeps fast property lookup and inherits no traps.
    const forwarding = Object.freeze(Object.setPrototypeOf({}, null));
    // Each ordinal caches the view for its own schema key and scalar type.
    let views: unknown[] | undefined;
    // Out-of-range integer reads are safe on the private prototype-free column.
    // Other inputs may change the order during coercion inside physicalIndex.
    const naturalIndex = (i: number) =>
        Number.isInteger(i) && i >= 0 ? i : physicalIndex(i);
    const permutedIndex = (i: number) =>
        Number.isInteger(i) && i >= 0 && i < length
            ? order![i]
            : physicalIndex(i);
    const rotatedIndex = (i: number) =>
        Number.isInteger(i) && i >= 0 && i < length
            ? slot(i)
            : physicalIndex(i);
    const layout = { index: naturalIndex };
    function bindColumn(field: number): TableColumn<TableScalar> {
        const column = columns[field];
        const write = writers[field];
        return Object.freeze({
            length,
            at(index: number) {
                return column[layout.index(index)];
            },
            toArray() {
                const result = privateSlots<TableScalar>(length);
                // Logical order starts at head and wraps once in the physical ordering.
                const permutation = order;
                const beforeWrap = length - head;
                if (permutation) {
                    for (let i = 0; i < beforeWrap; i++)
                        result[i] = column[permutation[i + head]];
                    for (let i = beforeWrap; i < length; i++)
                        result[i] = column[permutation[i - beforeWrap]];
                } else if (head) {
                    for (let i = 0; i < beforeWrap; i++)
                        result[i] = column[i + head];
                    for (let i = beforeWrap; i < length; i++)
                        result[i] = column[i - beforeWrap];
                } else {
                    for (let i = 0; i < length; i++) result[i] = column[i];
                }
                Object.setPrototypeOf(result, Array.prototype);
                return result;
            },
            set(index: number, value: TableScalar) {
                assertWriting();
                const i =
                    typeof index === "number" &&
                    index >>> 0 === index &&
                    index < length
                        ? contiguousLength
                            ? index
                            : slot(index)
                        : physicalIndex(index);
                if (i < 0)
                    throw new RangeError("Table column index out of range");
                checkScalar(value);
                write(i, value);
            },
            sum() {
                const total = sumRange(column, order, head, length, 0);
                return head ? sumRange(column, order, 0, head, total) : total;
            },
        });
    }
    function everyMany(
        keys: readonly string[],
        count: number,
        call: (...values: TableScalar[]) => unknown,
    ) {
        const selected = privateSlots<TableScalar[]>(count);
        for (let i = 0; i < count; i++)
            selected[i] = columns[columnIndex(keys[i])];
        const size = count + 1;
        let args = callArguments;
        if (!args || args.length !== size) {
            // Fill private slots before using the ordinary fast apply path.
            args = privateSlots<TableScalar>(size);
            for (let i = 0; i < size; i++) args[i] = undefined;
            Object.setPrototypeOf(args, Array.prototype);
            // Repeated projection keys cannot grow the retained buffer beyond the schema.
            if (count <= columns.length) callArguments = args;
        }
        try {
            if (!length) return true;
            const row = slot(0);
            for (let field = 0; field < count; field++) {
                args[field] = selected[field][row];
            }
            args[count] = 0;
            if (!applyFunction(call, undefined, args)) return false;
            return visitWideRemainder(selected, args, call, length, slot);
        } finally {
            // The callback already owns its argument values. Release old cell values here.
            for (let i = 0; i < size; i++) args[i] = undefined;
        }
    }
    let snapshotKeys: string[] | undefined;
    const table: ScalarTable<Entry> = {
        column<Key extends Field<Entry>>(key: Key) {
            const field = columnIndex(key);
            views ??= privateSlots<unknown>(columns.length);
            return (views[field] ??= bindColumn(field)) as TableColumn<
                Entry[Key]
            >;
        },
        length,
        at(index) {
            const j =
                typeof index === "number" &&
                index >>> 0 === index &&
                index < contiguousLength
                    ? index
                    : physicalIndex(index);
            if (j < 0) return undefined;
            let found = handles[j];
            if (found === undefined) {
                found = new Proxy(shape, forwarding);
                registerRow(found, j);
                handles[j] = found;
            }
            lastRow = found;
            lastIndex = j;
            return found;
        },
        snapshot(index) {
            const physical = physicalIndex(index);
            if (physical < 0) return undefined;
            snapshotKeys ??= Array.from(fieldIndex.keys());
            return Object.freeze(
                new SnapshotRecord(snapshotKeys, columns, physical),
            ) as Readonly<Entry>;
        },
        every(keys, predicate) {
            const count = keys.length;
            if (!count || typeof predicate !== "function")
                throw new TypeError("Expected fields and a table predicate");
            if (!Number.isInteger(count) || count < 0 || count > 0xffffffff)
                throw new RangeError("Invalid table projection length");
            const call = predicate as (...values: TableScalar[]) => unknown;
            if (count > 3 && count <= directProjectionLimit) {
                const visit = bindTableVisitor(
                    keys,
                    count,
                    columns,
                    columnIndex,
                    call,
                );
                let i = 0;
                for (; i < contiguousLength; i++)
                    if (!visit(i, i)) return false;
                for (; i < length; i++) if (!visit(slot(i), i)) return false;
                return true;
            }
            if (count > directProjectionLimit)
                return everyMany(keys, count, call);
            let i = 0;
            const first = columns[columnIndex(keys[0])];
            if (count === 1) {
                for (; i < contiguousLength; i++)
                    if (!call(first[i], i)) return false;
                for (; i < length; i++) {
                    const j = slot(i);
                    if (!call(first[j], i)) return false;
                }
                return true;
            }
            const second = columns[columnIndex(keys[1])];
            if (count === 2) {
                for (; i < contiguousLength; i++)
                    if (!call(first[i], second[i], i)) return false;
                for (; i < length; i++) {
                    const j = slot(i);
                    if (!call(first[j], second[j], i)) return false;
                }
                return true;
            }
            const third = columns[columnIndex(keys[2])];
            for (; i < contiguousLength; i++)
                if (!call(first[i], second[i], third[i], i)) return false;
            for (; i < length; i++) {
                const j = slot(i);
                if (!call(first[j], second[j], third[j], i)) return false;
            }
            return true;
        },
        update(edit) {
            if (writing)
                throw new Error(
                    "Nested writes to the same store are not supported.",
                );
            paths = delivery.tracksPaths ? new Set() : null;
            changed = false;
            writing = true;
            const startHead = head,
                startOrder = order;
            try {
                edit(table);
            } catch (error) {
                // A failed update leaves no trace: no values, no order, no deliveries.
                paths = null;
                writing = false;
                rollback(startHead, startOrder);
                throw error;
            }
            const committed = changed;
            const pending = paths;
            paths = null;
            writing = false;
            // A single logged write is the common case; release it inline.
            if (undoLength === 3) {
                undo[2] = undefined;
                undoLength = 0;
            } else if (undoLength) forgetUndo();
            if (committed) {
                UpdateGeneration.increment();
                delivery.publish(pending);
            }
            return committed;
        },
        rotate(distance = 1) {
            assertWriting();
            if (!Number.isSafeInteger(distance))
                throw new RangeError("Expected an integer rotation distance");
            if (!length) return;
            const offset = distance % length;
            if (!offset) return;
            head = (head + offset + length) % length;
            contiguousLength = !head && !order ? length : 0;
            if (head) layout.index = rotatedIndex;
            else layout.index = order ? permutedIndex : naturalIndex;
            markOrder();
        },
        reorder(positions) {
            assertWriting();
            if (positions.length !== length)
                throw new RangeError("Expected a complete table permutation");
            const next = new Uint32Array(length),
                seen = new Uint8Array(length);
            const startingHead = head;
            let changed = false;
            for (let i = 0; i < length; i++) {
                const pos = positions[i];
                // Only an in-range, unseen integer has a zero byte in the marker.
                if (typeof pos !== "number" || seen[pos] !== 0)
                    throw new RangeError(
                        "Expected distinct valid table positions",
                    );
                const shifted = pos + startingHead;
                next[i] = shifted >= length ? shifted - length : shifted;
                seen[pos] = 1;
                if (pos !== i) changed = true;
            }
            if (!changed) return;
            // Reading a user-supplied position may itself have changed the order.
            if (head !== startingHead) {
                const delta = (head - startingHead + length) % length;
                for (let i = 0; i < length; i++) {
                    const shifted = next[i] + delta;
                    next[i] = shifted >= length ? shifted - length : shifted;
                }
            }
            if (order)
                for (let i = 0; i < length; i++) next[i] = order[next[i]];
            order = next;
            head = 0;
            contiguousLength = 0;
            layout.index = permutedIndex;
            markOrder();
        },
        subscribe(listener) {
            return delivery.subscribe(listener);
        },
        subscribeCell(index, field, listener) {
            if (!Number.isInteger(index) || index < 0 || index >= length)
                throw new RangeError("Expected a valid table position");
            const id = columnIndex(field),
                physical = slot(index);
            const address = numericCells
                ? id * length + physical
                : id + "/" + physical;
            return delivery.subscribe(listener, address);
        },
    };
    Object.freeze(table);
    const delivery = new TableDelivery(table);
    return table;
}
