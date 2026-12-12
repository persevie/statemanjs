import { CustomComparator, DefaultComparator } from "./entities";

export function equal<T>(
    before: T,
    after: T,
    mode: DefaultComparator,
    custom?: CustomComparator<T>,
): boolean {
    if (mode === "none") return false;
    if (mode === "custom") {
        if (!custom) throw new Error("Custom comparator is not provided.");
        return custom(before, after);
    }
    if (before === after) return true;
    if (
        mode !== "shallow" ||
        !before ||
        !after ||
        typeof before !== "object" ||
        typeof after !== "object"
    )
        return false;
    const proto = Object.getPrototypeOf(before);
    if (
        Object.getPrototypeOf(after) !== proto ||
        (proto !== null && proto !== Object.prototype && !Array.isArray(before))
    )
        return false;
    if (Array.isArray(before) && before.length !== (after as unknown[]).length)
        return false;
    const a = before as Record<PropertyKey, unknown>,
        b = after as Record<PropertyKey, unknown>;
    const keys = Reflect.ownKeys(a);
    return (
        keys.length === Reflect.ownKeys(b).length &&
        keys.every((k) => Object.hasOwn(b, k) && a[k] === b[k])
    );
}
