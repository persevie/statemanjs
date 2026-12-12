/* eslint-disable @typescript-eslint/no-explicit-any */
import { StatemanjsAPI } from "../api/statemanjsApi";
import type { StateView } from "../api/stateView";
import type { OwnedStateAPI } from "../api/ownedStateAPI";
import {
    revisions,
    registerComputed,
    registerMutable,
    hasDerivedInput,
    nativeRevision,
    inspectParent,
    hasMultipleRoots,
    commonRoot,
} from "../shared/graphSource";
import { StatemanjsComputedAPI } from "../api/statemanjsComputedAPI";
import {
    StatemanjsComputedServiceOptions,
    SubscriptionCb,
    SubscriptionOptions,
    UnsubscribeCb,
} from "../shared/entities";
import { shareRepeated } from "../shared/dependencyRevisions";
import { createComputedCache } from "./computedCache";
import { OwnedStateCore } from "./ownedStateCore";
import { bindFunction } from "../shared/nativeCalls";
import {
    flushScheduledComputed,
    createComputedSchedule,
} from "../shared/computedScheduler";
import { ComputedFanout, markJoin, isJoin } from "../shared/computedFanout";
import { ChangeDelivery } from "../shared/changeDelivery";
import {
    markOpaqueSources,
    UpdateGeneration,
} from "../shared/updateGeneration";
import { defineOwnedData } from "../shared/ownedGraph";

export class StatemanjsService<E> implements OwnedStateAPI<E> {
    declare readonly get: OwnedStateAPI<E>["get"];
    declare readonly getRevision: () => number;
    declare readonly set: OwnedStateAPI<E>["set"];
    declare readonly update: OwnedStateAPI<E>["update"];
    declare readonly at: OwnedStateAPI<E>["at"];
    declare readonly sumBy: OwnedStateAPI<E>["sumBy"];
    declare readonly live: OwnedStateAPI<E>["live"];
    declare readonly updateFields: OwnedStateAPI<E>["updateFields"];
    declare readonly subscribe: OwnedStateAPI<E>["subscribe"];
    declare readonly unsubscribeAll: () => void;
    declare readonly getActiveSubscribersCount: () => number;
    declare readonly copy: () => E;

    constructor(element: E, batch: boolean) {
        const source = new OwnedStateCore(element, batch);
        // The application holds this object, so its prototype stays ordinary:
        // own data properties, in declaration order, never pass through
        // inherited setters.
        defineOwnedData(this, "get", bindFunction(source.get, source));
        defineOwnedData(this, "getRevision", () => source.revision);
        defineOwnedData(this, "set", bindFunction(source.set, source));
        defineOwnedData(this, "update", bindFunction(source.update, source));
        defineOwnedData(this, "at", bindFunction(source.at, source));
        defineOwnedData(
            this,
            "sumBy",
            (...path: any[]) =>
                new StatemanjsComputedService<number, StateView<E>>(
                    source.sumReader(path),
                    [this],
                    { batch },
                ),
        );
        defineOwnedData(this, "live", bindFunction(source.live, source));
        defineOwnedData(
            this,
            "updateFields",
            bindFunction(source.updateFields, source),
        );
        defineOwnedData(
            this,
            "subscribe",
            bindFunction(source.subscribe, source),
        );
        defineOwnedData(
            this,
            "unsubscribeAll",
            bindFunction(source.unsubscribeAll, source),
        );
        defineOwnedData(
            this,
            "getActiveSubscribersCount",
            bindFunction(source.getActiveSubscribersCount, source),
        );
        defineOwnedData(this, "copy", bindFunction(source.copy, source));
        registerMutable(this, source);
    }

    /**
     * Create a computed state for a state property.
     * @param selectorFn A function that returns a value of a state property.
     * @returns A computed state.
     */
    createSelector<T>(
        selectorFn: (state: StateView<E>) => T,
        subscriptionOptions: SubscriptionOptions<StateView<E>> = {},
    ): StatemanjsComputedAPI<T> {
        const selector = (): T => selectorFn(this.get());
        return new StatemanjsComputedService<T, StateView<E>>(
            selector,
            [this],
            {
                ...subscriptionOptions,
            },
        );
    }
}

type Observation<T> = {
    published: number;
    delivery: ChangeDelivery<T>;
    stops: UnsubscribeCb[];
    schedule: () => void;
};

export class StatemanjsComputedService<
    T,
    Source = unknown,
> implements StatemanjsComputedAPI<T> {
    declare readonly get: () => StateView<T>;
    declare readonly getRevision: () => number;
    declare readonly copy: () => T;
    declare private observation: Observation<StateView<T>> | undefined;
    declare private readonly allNative: boolean;
    declare private foreignRevision: number;
    declare readonly getActiveSubscribersCount: () => number;
    declare readonly unsubscribeAll: () => void;
    declare readonly subscribe: (
        callback: SubscriptionCb<StateView<T>>,
        options?: SubscriptionOptions<StateView<T>>,
    ) => UnsubscribeCb;

    declare private compute: () => T;
    declare private deps: (StatemanjsAPI<any> | StatemanjsComputedAPI<any>)[];
    declare private options: StatemanjsComputedServiceOptions<T, Source>;

    constructor(
        compute: () => T,
        deps: (StatemanjsAPI<any> | StatemanjsComputedAPI<any>)[],
        options: StatemanjsComputedServiceOptions<T, Source>,
    ) {
        // The application holds this object: its fields are defined as own
        // data properties, in declaration order, before any closure can read
        // them, and never pass through inherited setters.
        defineOwnedData(this, "compute", compute);
        defineOwnedData(this, "deps", deps);
        defineOwnedData(this, "options", options);
        defineOwnedData(this, "get", undefined);
        defineOwnedData(this, "getRevision", undefined);
        defineOwnedData(this, "copy", undefined);
        defineOwnedData(this, "observation", undefined);
        defineOwnedData(this, "allNative", undefined);
        defineOwnedData(this, "foreignRevision", 0);
        defineOwnedData(
            this,
            "getActiveSubscribersCount",
            () => this.observation?.delivery.count ?? 0,
        );
        defineOwnedData(this, "unsubscribeAll", () =>
            this.observation?.delivery.clear(),
        );
        defineOwnedData(
            this,
            "subscribe",
            (
                callback: SubscriptionCb<StateView<T>>,
                options?: SubscriptionOptions<StateView<T>>,
            ) =>
                this.observe(
                    (this.observation ??= this.createObservation(
                        !!this.options.batch,
                    )),
                    callback,
                    options,
                ),
        );
        if (!deps.length) throw new Error("No dependencies provided");
        this.deps = [...new Set(deps)];
        const readers = this.deps.map(nativeRevision);
        const allNative = readers.every((read) => read !== undefined);
        this.allNative = allNative;
        // An external dependency may read any base store, even while detached.
        if (!allNative) markOpaqueSources();
        const join = allNative && readers.length > 1;
        // Distinct base stores cannot share an origin.
        const root =
            join && hasDerivedInput(this.deps) ? commonRoot(readers) : null;
        const parent = join ? root : (readers[0] ?? null);
        const inputs =
            join && (!root || hasMultipleRoots(root))
                ? shareRepeated(readers)
                : readers;
        const cache = createComputedCache(
            () => this.compute(),
            inputs,
            root,
            allNative,
            options,
            () => this.foreignRevision,
            () => !this.observation?.stops.length,
        );
        const canonicalGet = cache.get;
        this.get = canonicalGet;
        this.copy = cache.copy;
        this.getRevision = cache.getRevision;
        if (allNative) revisions.set(this, this.getRevision);
        if (allNative)
            registerComputed(this.getRevision, (request) =>
                request === inspectParent ? parent : canonicalGet,
            );
    }

    private createObservation(batch: boolean): Observation<StateView<T>> {
        const stops: UnsubscribeCb[] = [];
        const Delivery =
            !batch && this.allNative ? ComputedFanout : ChangeDelivery;
        const delivery = new Delivery(this.get, batch, () => {
            if (stops.length === 1) stops.pop()!();
            else for (const stop of stops.splice(0)) stop();
        });
        const observation: Observation<StateView<T>> = {
            published: -1,
            delivery,
            stops,
            schedule: createComputedSchedule(() => {
                if (!delivery.count) return;
                const revision = this.getRevision();
                if (revision === observation.published) return;
                observation.published = revision;
                delivery.publish(null);
            }),
        };
        if (this.allNative && this.deps.length > 1)
            markJoin(observation.schedule);
        return observation;
    }

    private observe(
        observation: Observation<StateView<T>>,
        callback: SubscriptionCb<StateView<T>>,
        options?: SubscriptionOptions<StateView<T>>,
    ) {
        if (!observation.delivery.count) {
            observation.published = this.getRevision();
            const filter = {
                properties: this.options.properties,
                notifyCondition: this.options.notifyCondition,
                protect: this.options.protect ?? true,
            };
            try {
                const schedule = observation.schedule;
                this.deps.forEach((dep) => {
                    const invalidate =
                        this.allNative || revisions.has(dep)
                            ? schedule
                            : () => {
                                  this.foreignRevision++;
                                  UpdateGeneration.increment();
                                  schedule();
                                  flushScheduledComputed();
                              };
                    observation.stops.push(dep.subscribe(invalidate, filter));
                });
            } catch (error) {
                for (const stop of observation.stops.splice(0)) stop();
                throw error;
            }
        }
        const delivery = observation.delivery;
        if (isJoin(callback) && delivery instanceof ComputedFanout)
            return delivery.subscribeJoin(this, callback, options);
        return delivery.subscribe(callback, options);
    }
}
