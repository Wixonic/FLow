import { EventEmitter } from "node:events";

export class ChangeNotifier {
	private readonly emitter = new EventEmitter();

	private revision = 0;

	constructor() {
		this.emitter.setMaxListeners(0);
	};

	get currentRevision(): number {
		return this.revision;
	};

	notify(): void {
		this.revision++;
		this.emitter.emit("change");
	};

	waitForChange(previousRevision: number, timeoutMilliseconds: number): Promise<void> {
		if (this.revision !== previousRevision) return Promise.resolve();

		return new Promise((resolve) => {
			let timer: NodeJS.Timeout | undefined;

			const finish = (): void => {
				if (timer !== undefined) clearTimeout(timer);

				this.emitter.off("change", finish);
				resolve();
			};

			timer = setTimeout(finish, timeoutMilliseconds);
			this.emitter.on("change", finish);
		});
	};
};

export const changeNotifier = new ChangeNotifier();