export class RoomQueue {
	private readonly tails = new Map<string, Promise<unknown>>();

	async run<T>(roomIdentifier: string, callback: () => T): Promise<T> {
		const previous = this.tails.get(roomIdentifier) ?? Promise.resolve();
		const execute = (): T => {
			const result = callback();

			if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as { then?: unknown }).then === "function") throw new Error("Room queue callbacks must be synchronous.");

			return result;
		};
		const next = previous.then(execute, execute);

		this.tails.set(roomIdentifier, next.catch(() => undefined));

		return next;
	};
};

export const roomQueue = new RoomQueue();