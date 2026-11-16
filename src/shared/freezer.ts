export class Freezer {
	static deepFreeze<T>(value: T): T {
		if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;

		const prototype = Object.getPrototypeOf(value);

		if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) return value;

		for (const child of Object.values(value as unknown as Record<string, unknown>)) Freezer.deepFreeze(child);

		return Object.freeze(value);
	};
};