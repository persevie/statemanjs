import { RootPair, type RootClock } from "../shared/graphSource";
import type { ComputedOptions } from "../shared/entities";
import type { StateView } from "../api/stateView";
import { equal } from "../shared/comparison";
import { UpdateGeneration } from "../shared/updateGeneration";
import {
    OwnedGraph,
    registeredViewStatus,
    copyOwned,
} from "../shared/ownedGraph";
import { viewValue } from "./ownedViews";

const emptyRevisions: number[] = [];

export function createComputedCache<T>(
    compute: () => T,
    readRevisions: Array<(() => number) | undefined>,
    root: RootClock | null,
    allNative: boolean,
    options: ComputedOptions<T>,
    foreignVersion: () => number,
    isDetached: () => boolean,
) {
    const mode = options.defaultComparator ?? "ref";
    if (mode === "custom" && !options.customComparator)
        throw new Error("Custom comparator is not provided.");
    const compareResults = mode === "custom" || mode === "shallow";
    let previousResult: T;
    let value: T;
    let graph: OwnedGraph | undefined;
    let revision = 0,
        generation = -1,
        computing = false;
    const hasOneSource = readRevisions.length === 1;
    let observedRevision = -1;
    const observedRevisions = hasOneSource
        ? emptyRevisions
        : readRevisions.map(() => -1);
    // Keep changes encountered before a later reader or the computation throws.
    let pendingChange = false;
    function refresh(sourceGeneration = UpdateGeneration.current) {
        if (computing)
            throw new Error("Circular dependency detected in computed state.");
        computing = true;
        // Computing or comparing can change a source. Only certify the revisions read here.
        try {
            let changed = revision === 0 || (!allNative && isDetached());
            let nextRevision = -1;
            if (hasOneSource) {
                const read = readRevisions[0];
                nextRevision = read ? read() : foreignVersion();
                if (nextRevision !== observedRevision) changed = true;
            } else {
                for (let i = 0; i < readRevisions.length; i++) {
                    const read = readRevisions[i];
                    const version = read ? read() : foreignVersion();
                    if (version !== observedRevisions[i]) {
                        observedRevisions[i] = version;
                        pendingChange = true;
                    }
                }
            }
            if (changed || pendingChange) {
                const result = compute();
                const isObjectResult =
                    result !== null && typeof result === "object";
                if (
                    revision === 0 ||
                    (mode === "ref" && isObjectResult) ||
                    !equal(
                        compareResults ? previousResult : value,
                        result,
                        mode,
                        options.customComparator,
                    )
                ) {
                    if (isObjectResult || typeof result === "function") {
                        const status = isObjectResult
                            ? registeredViewStatus(result)
                            : undefined;
                        if (status === "owned") value = result;
                        else {
                            graph ??= new OwnedGraph();
                            value = viewValue(
                                isObjectResult && status === undefined
                                    ? graph.acquireComputedResult(result)
                                    : graph.acquire(result),
                            ) as T;
                        }
                    } else value = result;
                    if (compareResults) previousResult = result;
                    revision++;
                }
                if (hasOneSource) observedRevision = nextRevision;
                else pendingChange = false;
            }
            if (allNative) generation = sourceGeneration;
        } finally {
            computing = false;
        }
    }
    if (root instanceof RootPair) {
        const { first, second } = root;
        let previousLeft = -1,
            previousRight = -1;
        function validatePair() {
            const left = first.revision,
                right = second.revision;
            if (previousLeft !== left || previousRight !== right) {
                refresh();
                previousLeft = left;
                previousRight = right;
            }
        }
        return {
            get(): StateView<T> {
                validatePair();
                return value as StateView<T>;
            },
            copy(): T {
                validatePair();
                return typeof value === "object" ? copyOwned(value) : value;
            },
            getRevision() {
                validatePair();
                return revision;
            },
        };
    }
    if (root)
        return {
            get(): StateView<T> {
                const stamp = root.revision;
                if (generation !== stamp) refresh(stamp);
                return value as StateView<T>;
            },
            copy(): T {
                const stamp = root.revision;
                if (generation !== stamp) refresh(stamp);
                return typeof value === "object" ? copyOwned(value) : value;
            },
            getRevision() {
                const stamp = root.revision;
                if (generation !== stamp) refresh(stamp);
                return revision;
            },
        };
    return {
        get(): StateView<T> {
            if (generation !== UpdateGeneration.current) refresh();
            return value as StateView<T>;
        },
        copy(): T {
            if (generation !== UpdateGeneration.current) refresh();
            return typeof value === "object" ? copyOwned(value) : value;
        },
        getRevision() {
            if (generation !== UpdateGeneration.current) refresh();
            return revision;
        },
    };
}
