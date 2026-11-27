import { configuration } from "../config.ts";
import { BaseComponent } from "../lib/base.ts";
import { changeNotifier } from "../lib/change-notifier.ts";
import { stream } from "../lib/stream.ts";

export class Typing extends BaseComponent {
	private readonly rooms = new Map<string, Map<string, number>>();

	private readonly streamOrderings = new Map<string, number>();

	set(roomIdentifier: string, userIdentifier: string, typing: boolean, timeoutMilliseconds?: number): void {
		let users = this.rooms.get(roomIdentifier);

		if (!typing) {
			if (users === undefined || !users.has(userIdentifier)) return;

			users.delete(userIdentifier);

			if (users.size === 0) this.rooms.delete(roomIdentifier);

			this.streamOrderings.set(roomIdentifier, stream.next());

			changeNotifier.notify();

			return;
		}

		if (users === undefined) {
			users = new Map<string, number>();
			this.rooms.set(roomIdentifier, users);
		}

		const requestedTimeout = timeoutMilliseconds ?? configuration.typing.defaultTimeoutMilliseconds;
		const timeout = Math.max(1_000, Math.min(requestedTimeout, configuration.typing.maximumTimeoutMilliseconds));

		users.set(userIdentifier, Date.now() + timeout);
		this.streamOrderings.set(roomIdentifier, stream.next());

		changeNotifier.notify();
	};

	getUsers(roomIdentifier: string): string[] {
		const users = this.rooms.get(roomIdentifier);

		if (users === undefined) return [];

		const now = Date.now();
		let changed = false;

		for (const [userIdentifier, expiresAt] of users) {
			if (expiresAt > now) continue;

			users.delete(userIdentifier);
			changed = true;
		}

		if (users.size === 0) {
			this.rooms.delete(roomIdentifier);

			if (changed) {
				this.streamOrderings.set(roomIdentifier, stream.next());

				changeNotifier.notify();
			}

			return [];
		}

		if (changed) {
			this.streamOrderings.set(roomIdentifier, stream.next());

			changeNotifier.notify();
		}

		return [...users.keys()].sort();
	};

	getStreamOrdering(roomIdentifier: string): number {
		return this.streamOrderings.get(roomIdentifier) ?? 0;
	};
};

export const typing = new Typing();