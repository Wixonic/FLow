export function canonicalJson(value: unknown): string {
	if (value === null) return "null";

	if (typeof value === "string") return JSON.stringify(value);

	if (typeof value === "boolean") return value ? "true" : "false";

	if (typeof value === "number") {
		if (!Number.isSafeInteger(value)) throw new Error("Canonical JSON only supports safe integers.");

		return String(value);
	}

	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;

	if (typeof value === "object") {
		const record = value as Record<string, unknown>;
		const keys = Object.keys(record).sort();

		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
	}

	throw new Error(`Unsupported canonical JSON value: ${typeof value}.`);
};