import type { Event } from "../components/event.ts";

export interface StateResolutionContext {
	creator: string;
	stateKey: (type: string, stateKey: string) => string;
	findEvent: (eventIdentifier: string) => Event | undefined;
	powerLevelOf: (powerLevelsEvent: Event | undefined, creator: string, userIdentifier: string) => number;
	isAuthorized: (event: Event, state: Map<string, Event>) => boolean;
};

export class StateResolution {
	static resolve(stateSets: readonly Map<string, Event>[], context: StateResolutionContext): Map<string, Event> {
		if (stateSets.length === 0) return new Map();
		if (stateSets.length === 1) return new Map(stateSets[0]);

		const allKeys = new Set<string>();

		for (const stateSet of stateSets) {
			for (const key of stateSet.keys()) allKeys.add(key);
		}

		const unconflicted = new Map<string, Event>();
		const conflicted = new Map<string, Event[]>();

		for (const key of allKeys) {
			const byIdentifier = new Map<string, Event>();
			let missingInAtLeastOne = false;

			for (const stateSet of stateSets) {
				const event = stateSet.get(key);

				if (!event) {
					missingInAtLeastOne = true;
					continue;
				}

				byIdentifier.set(event.eventIdentifier, event);
			}

			if (!missingInAtLeastOne && byIdentifier.size === 1) {
				const only = byIdentifier.values().next().value;

				if (only) unconflicted.set(key, only);

				continue;
			}

			if (byIdentifier.size > 0) conflicted.set(key, [...byIdentifier.values()]);
		}

		if (conflicted.size === 0) return unconflicted;

		// Compute the auth difference across all state sets.
		const authChainsBySet = stateSets.map((stateSet) => StateResolution.collectAuthChain(stateSet, context));
		const authEventsUnion = new Map<string, Event>();
		const authCounts = new Map<string, number>();

		for (const chain of authChainsBySet) {
			for (const [eventIdentifier, event] of chain) {
				authEventsUnion.set(eventIdentifier, event);
				authCounts.set(eventIdentifier, (authCounts.get(eventIdentifier) ?? 0) + 1);
			}
		}

		const fullConflicted = new Map<string, Event>();

		for (const events of conflicted.values()) {
			for (const event of events) fullConflicted.set(event.eventIdentifier, event);
		}

		for (const [eventIdentifier, event] of authEventsUnion) {
			if ((authCounts.get(eventIdentifier) ?? 0) < stateSets.length) fullConflicted.set(eventIdentifier, event);
		}

		const powerEvents = new Map<string, Event>();
		const remainingEvents = new Map<string, Event>();

		for (const [eventIdentifier, event] of fullConflicted) {
			if (StateResolution.isPowerEvent(event)) powerEvents.set(eventIdentifier, event);
			else remainingEvents.set(eventIdentifier, event);
		}

		const resolved = new Map<string, Event>(unconflicted);
		const initialPowerLevels = unconflicted.get(context.stateKey("m.room.power_levels", ""));

		for (const event of StateResolution.reverseTopologicalPowerOrder(powerEvents, initialPowerLevels, context)) {
			if (event.stateKey === null) continue;
			if (context.isAuthorized(event, resolved)) resolved.set(context.stateKey(event.type, event.stateKey), event);
		}

		const resolvedPowerLevels = resolved.get(context.stateKey("m.room.power_levels", ""));
		const mainline = StateResolution.buildPowerLevelsMainline(resolvedPowerLevels, context);

		for (const event of StateResolution.mainlineOrder(remainingEvents, mainline, context)) {
			if (event.stateKey === null) continue;
			if (context.isAuthorized(event, resolved)) resolved.set(context.stateKey(event.type, event.stateKey), event);
		}

		// Unconflicted state always wins over auth-difference side effects.
		for (const [key, event] of unconflicted) resolved.set(key, event);

		return resolved;
	};

	private static collectAuthChain(stateSet: Map<string, Event>, context: StateResolutionContext): Map<string, Event> {
		const chain = new Map<string, Event>();
		const queue = [...stateSet.values()].flatMap((event) => event.authEvents);
		let index = 0;

		while (index < queue.length) {
			const identifier = queue[index++];

			if (identifier === undefined || chain.has(identifier)) continue;

			const event = context.findEvent(identifier);

			if (!event) continue;

			chain.set(identifier, event);
			queue.push(...event.authEvents);
		}

		return chain;
	};

	private static isPowerEvent(event: Event): boolean {
		if (event.type === "m.room.power_levels" && event.stateKey === "") return true;
		if (event.type === "m.room.join_rules" && event.stateKey === "") return true;

		if (event.type === "m.room.member" && event.stateKey !== null) {
			const membership = event.content.membership;

			return (membership === "leave" || membership === "ban") && event.sender !== event.stateKey;
		}

		return false;
	};

	private static reverseTopologicalPowerOrder(
		events: Map<string, Event>,
		powerLevelsEvent: Event | undefined,
		context: StateResolutionContext
	): Event[] {
		if (events.size === 0) return [];

		const inDegree = new Map<string, number>();
		const dependents = new Map<string, string[]>();

		for (const [eventIdentifier, event] of events) {
			let count = 0;

			for (const authIdentifier of event.authEvents) {
				if (!events.has(authIdentifier) || authIdentifier === eventIdentifier) continue;

				count++;

				const list = dependents.get(authIdentifier) ?? [];

				list.push(eventIdentifier);
				dependents.set(authIdentifier, list);
			}

			inDegree.set(eventIdentifier, count);
		}

		// Each event's sender power comes from the power levels event in its own
		// auth_events, falling back to the unconflicted power levels.
		const powerLevelsFor = (event: Event): Event | undefined => {
			for (const authIdentifier of event.authEvents) {
				const authEvent = context.findEvent(authIdentifier);

				if (authEvent?.type === "m.room.power_levels" && authEvent.stateKey === "") return authEvent;
			}

			return powerLevelsEvent;
		};

		const compare = (left: Event, right: Event): number => {
			const leftPower = context.powerLevelOf(powerLevelsFor(left), context.creator, left.sender);
			const rightPower = context.powerLevelOf(powerLevelsFor(right), context.creator, right.sender);

			if (leftPower !== rightPower) return rightPower - leftPower;
			if (left.originServerTs !== right.originServerTs) return left.originServerTs - right.originServerTs;

			return left.eventIdentifier < right.eventIdentifier ? -1 : left.eventIdentifier > right.eventIdentifier ? 1 : 0;
		};

		const ready: Event[] = [];

		for (const [eventIdentifier, degree] of inDegree) {
			if (degree !== 0) continue;

			const event = events.get(eventIdentifier);

			if (event) ready.push(event);
		}

		const ordered: Event[] = [];

		while (ready.length > 0) {
			ready.sort(compare);

			const current = ready.shift();

			if (!current) continue;

			ordered.push(current);

			for (const dependentIdentifier of dependents.get(current.eventIdentifier) ?? []) {
				const nextDegree = (inDegree.get(dependentIdentifier) ?? 0) - 1;

				inDegree.set(dependentIdentifier, nextDegree);

				if (nextDegree !== 0) continue;

				const dependent = events.get(dependentIdentifier);

				if (dependent) ready.push(dependent);
			}
		}

		if (ordered.length < events.size) {
			const seen = new Set(ordered.map((event) => event.eventIdentifier));
			const leftovers = [...events.values()].filter((event) => !seen.has(event.eventIdentifier)).sort(compare);

			ordered.push(...leftovers);
		}

		return ordered;
	};

	private static buildPowerLevelsMainline(resolvedPowerLevels: Event | undefined, context: StateResolutionContext): Map<string, number> {
		const chain: Event[] = [];
		const seen = new Set<string>();
		let current = resolvedPowerLevels;

		while (current && !seen.has(current.eventIdentifier)) {
			seen.add(current.eventIdentifier);
			chain.push(current);

			let parentPowerLevels: Event | undefined;

			for (const authIdentifier of current.authEvents) {
				const candidate = context.findEvent(authIdentifier);

				if (candidate?.type === "m.room.power_levels" && candidate.stateKey === "") {
					parentPowerLevels = candidate;
					break;
				}
			}

			current = parentPowerLevels;
		}

		chain.reverse();

		const positions = new Map<string, number>();

		for (let index = 0; index < chain.length; index++) {
			const event = chain[index];

			if (event) positions.set(event.eventIdentifier, index + 1);
		}

		return positions;
	};

	private static mainlinePosition(event: Event, mainline: Map<string, number>, context: StateResolutionContext): number {
		const direct = mainline.get(event.eventIdentifier);

		if (direct !== undefined) return direct;

		const queue = [...event.authEvents];
		const visited = new Set<string>();
		let index = 0;

		while (index < queue.length) {
			const identifier = queue[index++];

			if (identifier === undefined || visited.has(identifier)) continue;

			visited.add(identifier);

			const position = mainline.get(identifier);

			if (position !== undefined) return position;

			const candidate = context.findEvent(identifier);

			if (candidate) queue.push(...candidate.authEvents);
		}

		return 0;
	};

	private static mainlineOrder(
		events: Map<string, Event>,
		mainline: Map<string, number>,
		context: StateResolutionContext
	): Event[] {
		const positions = new Map<string, number>();

		for (const [eventIdentifier, event] of events) positions.set(eventIdentifier, StateResolution.mainlinePosition(event, mainline, context));

		return [...events.values()].sort((left, right) => {
			const leftPosition = positions.get(left.eventIdentifier) ?? 0;
			const rightPosition = positions.get(right.eventIdentifier) ?? 0;

			if (leftPosition !== rightPosition) return leftPosition - rightPosition;
			if (left.originServerTs !== right.originServerTs) return left.originServerTs - right.originServerTs;

			return left.eventIdentifier < right.eventIdentifier ? -1 : left.eventIdentifier > right.eventIdentifier ? 1 : 0;
		});
	};
};