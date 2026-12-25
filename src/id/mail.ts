import type { IdDatabase } from "./database.ts";
import { identityConfiguration } from "./config.ts";

export type EmailKind = "verify_email" | "login_alert" | "reset_password" | "change_email";

export interface EmailMessage {
	readonly kind: EmailKind;
	readonly to: string;
	readonly subject: string;
	readonly text: string;
	readonly html?: string;
	readonly dedupKey?: string;
}

export interface Mailer {
	send(message: EmailMessage): Promise<void>;
}

export interface PendingEmail {
	readonly id: number;
	readonly kind: EmailKind;
	readonly to_email: string;
	readonly subject: string;
	readonly text_body: string;
	readonly html_body: string | null;
	readonly attempts: number;
	readonly next_attempt_at: number;
}

const retryDelayMilliseconds = (attempts: number): number => {
	const exponent = Math.min(10, Math.max(0, attempts - 1));
	return Math.min(identityConfiguration.worker.maximumRetryMilliseconds, identityConfiguration.worker.initialRetryMilliseconds * 2 ** exponent);
};

export class Outbox {
	private readonly database: IdDatabase;
	private readonly clock: () => number;

	constructor(database: IdDatabase, clock: () => number = Date.now) {
		this.database = database;
		this.clock = clock;
	}

	enqueue(message: EmailMessage, now = this.clock()): boolean {
		const result = message.dedupKey
			? this.database.connection.prepare(
				"INSERT OR IGNORE INTO outbox (kind, to_email, subject, text_body, html_body, dedup_key, created_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
			).run(message.kind, message.to, message.subject, message.text, message.html ?? null, message.dedupKey, now, now)
			: this.database.connection.prepare(
				"INSERT INTO outbox (kind, to_email, subject, text_body, html_body, created_at, next_attempt_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
			).run(message.kind, message.to, message.subject, message.text, message.html ?? null, now, now);
		return Number(result.changes) > 0;
	}

	pending(limit = identityConfiguration.worker.maximumItemsPerBatch, now = this.clock()): PendingEmail[] {
		return this.database.connection.prepare(
			"SELECT id, kind, to_email, subject, text_body, html_body, attempts, next_attempt_at FROM outbox WHERE sent_at IS NULL AND next_attempt_at <= ? ORDER BY id ASC LIMIT ?"
		).all(now, limit) as unknown as PendingEmail[];
	}

	allPending(limit = 100): PendingEmail[] {
		return this.database.connection.prepare(
			"SELECT id, kind, to_email, subject, text_body, html_body, attempts, next_attempt_at FROM outbox WHERE sent_at IS NULL ORDER BY id ASC LIMIT ?"
		).all(limit) as unknown as PendingEmail[];
	}

	async deliverPending(mailer: Mailer, limit = identityConfiguration.worker.maximumItemsPerBatch, now = this.clock()): Promise<number> {
		let delivered = 0;
		for (const row of this.pending(limit, now)) {
			try {
				await mailer.send({
					kind: row.kind,
					to: row.to_email,
					subject: row.subject,
					text: row.text_body,
					...(row.html_body ? { html: row.html_body } : {})
				});
				this.database.connection.prepare("UPDATE outbox SET attempts = attempts + 1, sent_at = ?, next_attempt_at = 0, last_error = NULL, text_body = '', html_body = NULL WHERE id = ?").run(this.clock(), row.id);
				delivered++;
			} catch (error) {
				const attempts = row.attempts + 1;
				const nextAttemptAt = this.clock() + retryDelayMilliseconds(attempts);
				this.database.connection.prepare("UPDATE outbox SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?").run(attempts, String(error), nextAttemptAt, row.id);
			}
		}
		return delivered;
	}
}
