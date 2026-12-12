/* eslint-disable @typescript-eslint/no-explicit-any -- owned backing shapes vary by node kind. */
import { OwnedNode } from "../shared/ownedGraph";
import { ownedBacking, WriteScope } from "./ownedViews";
import type { AddressField } from "./ownedAddresses";

const missing = Symbol("missing state path");

function watchedValue(node: OwnedNode, key: string, scope?: WriteScope) {
    const backing = ownedBacking(node, scope);
    if (key === "size" && (node.kind === "map" || node.kind === "set"))
        return backing.size;
    if (node.bytes) {
        if (key === "buffer") return node.bytes.buffer;
        if (key === "length" || key === "byteLength" || key === "byteOffset")
            return backing[key];
    }
    const descriptor = Object.getOwnPropertyDescriptor(backing, key);
    return descriptor ? descriptor.value : missing;
}

// A path can be affected before its last slot is reached, for example by a move.
function target(
    root: unknown,
    path: string,
    scope?: WriteScope,
    field?: AddressField,
) {
    let node = root;
    for (const segment of path ? path.split(".") : []) {
        if (!(node instanceof OwnedNode)) return false;
        if (field && node === field.node && segment === field.key) return true;
        const before = watchedValue(node, segment);
        if (scope && !Object.is(before, watchedValue(node, segment, scope)))
            return true;
        node = before;
    }
    return node instanceof OwnedNode ? node : false;
}

function forEachChild(node: OwnedNode, visit: (child: unknown) => void) {
    if (node.bytes) visit(node.bytes.buffer);
    if (node.kind === "map") {
        for (const [key, value] of node.data) {
            visit(key);
            visit(value);
        }
    } else if (node.kind === "set") {
        for (const value of node.data) visit(value);
    } else if (node.kind === "record" || node.kind === "array") {
        for (const key of Reflect.ownKeys(node.data)) visit(node.data[key]);
    }
}

type ParentIndex = WeakMap<OwnedNode, OwnedNode | Set<OwnedNode>>;

function indexParents(root: OwnedNode): ParentIndex {
    const parents: ParentIndex = new WeakMap();
    const nodes = new Set([root]);
    // The Set iterator also visits newly added descendants. Each node is scanned once.
    for (const node of nodes) {
        forEachChild(node, (child) => {
            if (!(child instanceof OwnedNode)) return;
            const parent = parents.get(child);
            if (!parent) parents.set(child, node);
            else if (parent instanceof Set) parent.add(node);
            else if (parent !== node)
                parents.set(child, new Set([parent, node]));
            nodes.add(child);
        });
    }
    return parents;
}

function ancestors(parents: ParentIndex, changed: Iterable<OwnedNode>) {
    const affected = new Set(changed);
    for (const node of affected) {
        const parent = parents.get(node);
        if (parent instanceof Set) {
            for (const owner of parent) affected.add(owner);
        } else if (parent) affected.add(parent);
    }
    return affected;
}

function changedRecordLinks(from: any, to: any) {
    for (const key of Reflect.ownKeys(from)) {
        const value = from[key];
        if (
            value instanceof OwnedNode &&
            (!Object.hasOwn(to, key) || to[key] !== value)
        )
            return true;
    }
    return false;
}

function changedMapLinks(
    from: Map<unknown, unknown>,
    to: Map<unknown, unknown>,
) {
    for (const [key, value] of from) {
        if (key instanceof OwnedNode && !to.has(key)) return true;
        if (value instanceof OwnedNode && to.get(key) !== value) return true;
    }
    return false;
}

function changedSetLinks(from: Set<unknown>, to: Set<unknown>) {
    for (const value of from)
        if (value instanceof OwnedNode && !to.has(value)) return true;
    return false;
}

function graphLinksChanged(scope: WriteScope) {
    for (const [node, after] of scope.changes) {
        const before = node.data;
        switch (node.kind) {
            case "record":
            case "array":
                if (
                    changedRecordLinks(before, after) ||
                    changedRecordLinks(after, before)
                )
                    return true;
                break;
            case "map":
                if (
                    changedMapLinks(before, after) ||
                    changedMapLinks(after, before)
                )
                    return true;
                break;
            case "set":
                if (
                    changedSetLinks(before, after) ||
                    changedSetLinks(after, before)
                )
                    return true;
                break;
        }
    }
    return false;
}

/** Indexes the committed graph only when a branch filter needs reachability. */
export class OwnedPaths {
    declare private parents: ParentIndex | undefined;

    constructor() {
        // A plain assignment: the prototype is null, so no inherited setter
        // intercepts it.
        this.parents = undefined;
    }

    changed(
        root: unknown,
        paths: ReadonlySet<string>,
        change: WriteScope | AddressField,
        scalarOnly: boolean,
    ) {
        const result = new Set<string>();
        const scope = change instanceof WriteScope ? change : undefined;
        const field = change instanceof WriteScope ? undefined : change;
        let reachable: Set<OwnedNode> | undefined;
        for (const path of paths) {
            const watched = target(root, path, scope, field);
            if (!watched) continue;
            if (
                watched === true ||
                (field ? field.node === watched : scope!.changes.has(watched))
            )
                result.add(path);
            else {
                this.parents ??= indexParents(root as OwnedNode);
                reachable ??= ancestors(
                    this.parents,
                    field ? [field.node] : scope!.changes.keys(),
                );
                if (reachable.has(watched)) result.add(path);
            }
        }
        // Slot resolution compares old and staged values. Reachability uses the
        // old graph, so keep its index through this comparison and retire it afterward.
        if (this.parents && !scalarOnly && scope && graphLinksChanged(scope))
            this.parents = undefined;
        return result;
    }
}

// Constructor fields must not pass through application-defined setters.
Object.setPrototypeOf(OwnedPaths.prototype, null);
