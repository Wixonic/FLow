import { randomUUID } from "node:crypto";

import { InternalApiError } from "../shared/internal-client.ts";
import { logger } from "../shared/logger.ts";
import { identityConfiguration, type IdConfig } from "./config.ts";
import { hashPassword, randomToken, sha256, verifyPassword } from "./crypto.ts";
import type { IdDatabase } from "./database.ts";
import { IdError, invalidInput } from "./errors.ts";
import { Outbox, type EmailMessage, type Mailer } from "./mail.ts";

export type AccountStatus = "pending" | "active" | "closed";
export type EmailSource = "email" | "github" | "discord";
export type ExternalProvider = "github" | "discord";

export interface AccountRecord {
	readonly id: string;
	readonly handle: string | null;
	readonly email: string;
	readonly emailVerifiedAt: number | null;
	readonly emailSource: EmailSource | null;
	readonly passwordHash: string | null;
	readonly displayName: string;
	readonly bio: string;
	readonly publicEnabled: boolean;
	readonly status: AccountStatus;
	readonly createdAt: number;
	readonly closedAt: number | null;
}

export interface SessionRecord {
	readonly id: string;
	readonly accountId: string;
	readonly authMethod: string;
	readonly expiresAt: number;
	readonly createdAt: number;
}

export interface SessionInfo extends SessionRecord {
	readonly userAgent: string;
	readonly current: boolean;
}

export interface IssuedSession {
	readonly session: SessionRecord;
	readonly token: string;
	readonly csrfToken: string;
}

export interface AuthenticatedSession {
	readonly account: AccountRecord;
	readonly session: SessionRecord;
}

export interface PublicProfile {
	readonly handle: string;
	readonly displayName: string;
	readonly bio: string;
}

export interface ExternalIdentityRecord {
	readonly provider: ExternalProvider;
	readonly username: string | null;
	readonly createdAt: number;
}

export interface MatrixAccountRecord {
	readonly homeserver: string;
	readonly userId: string;
	readonly linkedAt: number;
}

export interface HandleAvailability {
	readonly handle: string;
	readonly available: boolean;
	readonly reason?: "invalid" | "reserved" | "taken";
}

export interface MatrixProvisioner {
	ensureLocalUser(input: { localpart: string; displayName: string }): Promise<{ created: boolean }>;
}

interface AccountRow {
	id: string;
	handle: string | null;
	email: string;
	email_verified_at: number | null;
	email_source: string | null;
	password_hash: string | null;
	display_name: string;
	bio: string;
	public_enabled: number;
	status: string;
	created_at: number;
	closed_at: number | null;
	pending_email: string | null;
}

const handlePattern = /^[a-z][a-z0-9_]{2,29}$/;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const externalProviders = new Set<string>(["github", "discord"]);

const accountSelect = `
	SELECT a.id, a.email, a.email_verified_at, a.email_source, a.password_hash, a.display_name, a.bio,
		a.public_enabled, a.status, a.created_at, a.closed_at, a.pending_email, h.handle
	FROM accounts a LEFT JOIN handles h ON h.account_id = a.id
`;

const toAccount = (row: AccountRow): AccountRecord => ({
	id: row.id,
	handle: row.handle,
	email: row.email,
	emailVerifiedAt: row.email_verified_at,
	emailSource: row.email_source === "github" || row.email_source === "discord" ? row.email_source : row.email_verified_at ? "email" : null,
	passwordHash: row.password_hash,
	displayName: row.display_name,
	bio: row.bio,
	publicEnabled: row.public_enabled === 1,
	status: row.status === "active" || row.status === "closed" ? row.status : "pending",
	createdAt: row.created_at,
	closedAt: row.closed_at
});

const escapeHtml = (value: string): string => value.replace(/[&<>"']/g, (char) => ({
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	"\"": "&quot;",
	"'": "&#39;"
})[char] ?? char);

const cleanText = (value: unknown, field: string): string => {
	if (typeof value !== "string") throw invalidInput(`${field} must be text.`);
	const cleaned = value.trim();
	if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(cleaned)) throw invalidInput(`${field} contains invalid characters.`);
	return cleaned;
};

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (value: number) => String(value).padStart(2, "0");

export const formatUtcTimestamp = (milliseconds: number): string => {
	const date = new Date(milliseconds);
	return `${months[date.getUTCMonth()]} ${date.getUTCDate()}, ${date.getUTCFullYear()} · ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())} UTC`;
};

export const describeDevice = (rawUserAgent: string): string => {
	const value = rawUserAgent.trim();
	if (!value) return "Unknown device";

	const browser = /Edg\//.test(value) ? "Edge"
		: /OPR\//.test(value) ? "Opera"
			: /Firefox\//.test(value) ? "Firefox"
				: /Chrome\//.test(value) ? "Chrome"
					: /Safari\//.test(value) ? "Safari"
						: null;
	const system = /iPhone|iPad|iPod/.test(value) ? "iOS"
		: /Android/.test(value) ? "Android"
			: /Mac OS X|Macintosh/.test(value) ? "macOS"
				: /Windows/.test(value) ? "Windows"
					: /Linux/.test(value) ? "Linux"
						: null;

	if (browser && system) return `${browser} on ${system}`;
	if (browser) return browser;
	if (system) return system;
	return value.slice(0, 120);
};

const methodLabel = (method: string): string => ({
	email: "Email and password",
	password: "Email and password",
	github: "GitHub",
	discord: "Discord"
})[method] ?? method;

const emailShell = (input: { title: string; bodyHtml: string; footer: string; preheader?: string }): string => {
	const glyph = `<span style="display:inline-grid;place-items:center;width:18px;height:18px;border-radius:5px;background:#ffffff;color:#000000;font-size:9px;font-weight:900;line-height:18px;vertical-align:middle">F</span>`;
	return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(input.title)}</title></head>
<body style="margin:0;padding:0;background:#000000;color:#ffffff;font-family:'Open Sans','Roboto',-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;-webkit-font-smoothing:antialiased">
${input.preheader ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0">${escapeHtml(input.preheader)}</div>` : ""}
<div style="width:100%;background:#000000;padding:42px 18px 48px">
<div style="width:100%;max-width:360px;margin:0 auto">
<div style="padding:0 0 16px;border-bottom:1px solid rgba(255,255,255,0.09);font-size:12px;font-weight:700;letter-spacing:0.01em">${glyph} <span style="margin-left:5px;vertical-align:middle">FLow</span></div>
<div style="padding:22px 0 20px">
<h1 style="margin:0 0 10px;font-size:19px;line-height:1.22;font-weight:600;letter-spacing:-0.025em;color:#ffffff">${escapeHtml(input.title)}</h1>
${input.bodyHtml}
</div>
<div style="padding:16px 0 0;border-top:1px solid rgba(255,255,255,0.09);font-size:10px;line-height:1.6;color:rgba(255,255,255,0.42)">${escapeHtml(input.footer)}</div>
</div>
</div>
</body>
</html>`;
};

const emailButton = (href: string, label: string): string => `<a href="${escapeHtml(href)}" style="display:block;margin:15px 0 14px;padding:11px 14px;border-radius:8px;background:#ffffff;color:#000000;font-size:12px;font-weight:700;text-align:center;text-decoration:none">${escapeHtml(label)}</a>`;

const emailUrl = (href: string): string => `<div style="margin:0 0 14px;font-family:ui-monospace,Menlo,Consolas,monospace;font-size:9px;line-height:1.55;color:rgba(255,255,255,0.42);word-break:break-all">${escapeHtml(href)}</div>`;

const emailParagraph = (html: string): string => `<p style="margin:0 0 11px;font-size:12px;line-height:1.65;color:rgba(255,255,255,0.68)">${html}</p>`;

const emailDetailRows = (rows: Array<[string, string]>): string => {
	const items = rows.map(([label, value], index) => `<div style="display:flex;justify-content:space-between;gap:14px;padding:8px 0;${index < rows.length - 1 ? "border-bottom:1px solid rgba(255,255,255,0.09);" : ""}font-size:10.5px;line-height:1.45"><span style="font-family:ui-monospace,Menlo,Consolas,monospace;font-size:9px;letter-spacing:0.04em;color:rgba(255,255,255,0.42)">${escapeHtml(label)}</span><span style="color:rgba(255,255,255,0.68);text-align:right">${escapeHtml(value)}</span></div>`).join("");
	return `<div style="margin:13px 0;padding:2px 11px;border:1px solid rgba(255,255,255,0.09);border-radius:9px;background:rgba(255,255,255,0.018)">${items}</div>`;
};

export class AccountService {
	readonly database: IdDatabase;
	readonly config: IdConfig;
	private readonly mailer: Mailer | undefined;
	private readonly provisioner: MatrixProvisioner | undefined;
	private readonly clock: () => number;
	readonly outbox: Outbox;
	private dummyHash: Promise<string> | undefined;
	private mailTask: Promise<void> | undefined;
	private provisioningTask: Promise<void> | undefined;

	constructor(database: IdDatabase, config: IdConfig, options: { mailer?: Mailer; clock?: () => number; provisioner?: MatrixProvisioner } = {}) {
		this.database = database;
		this.config = config;
		this.mailer = options.mailer;
		this.provisioner = options.provisioner;
		this.clock = options.clock ?? Date.now;
		this.outbox = new Outbox(database, this.clock);
	}

	now(): number {
		return this.clock();
	}

	private normalizeHandle(value: unknown): string {
		if (typeof value !== "string") throw new IdError("INVALID_HANDLE", 400, "Choose a valid handle.");
		const handle = value.trim().toLowerCase();
		if (!handlePattern.test(handle) || this.config.reservedHandles.has(handle)) throw new IdError("INVALID_HANDLE", 400, "Choose a valid handle.");
		return handle;
	}

	private normalizeEmail(value: unknown): string {
		if (typeof value !== "string") throw invalidInput("Enter a valid email address.");
		const email = value.trim().toLowerCase();
		if (email.length > 254 || !emailPattern.test(email)) throw invalidInput("Enter a valid email address.");
		return email;
	}

	private validatePassword(value: unknown): string {
		if (typeof value !== "string" || value.length < this.config.passwordMinLength || value.length > this.config.passwordMaxLength) {
			throw invalidInput(`Password must be between ${this.config.passwordMinLength} and ${this.config.passwordMaxLength} characters.`);
		}
		return value;
	}

	private findAccountById(id: string): AccountRecord | null {
		const row = this.database.connection.prepare(`${accountSelect} WHERE a.id = ?`).get(id) as unknown as AccountRow | undefined;
		return row ? toAccount(row) : null;
	}

	private findAccountByEmail(email: string): AccountRecord | null {
		const row = this.database.connection.prepare(`${accountSelect} WHERE a.email = ?`).get(email) as unknown as AccountRow | undefined;
		return row ? toAccount(row) : null;
	}

	getAccount(accountId: string): AccountRecord | null {
		return this.findAccountById(accountId);
	}

	emailInUse(rawEmail: string): boolean {
		const email = rawEmail.trim().toLowerCase();
		const row = this.database.connection.prepare("SELECT 1 AS found FROM accounts WHERE email = ? OR pending_email = ?").get(email, email);
		return Boolean(row);
	}

	private requireActiveAccount(accountId: string): AccountRecord {
		const account = this.findAccountById(accountId);
		if (!account || account.status !== "active") throw new IdError("UNAUTHENTICATED", 401, "Sign in to continue.");
		return account;
	}

	private insertSession(accountId: string, method: string, userAgent: string, now: number): IssuedSession {
		const token = randomToken(32);
		const csrfToken = randomToken(24);
		const id = randomUUID();
		const expiresAt = now + this.config.sessionTtlMs;
		this.database.connection.prepare(
			"INSERT INTO sessions (id, account_id, token_hash, csrf_hash, auth_method, user_agent, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
		).run(id, accountId, sha256(token), sha256(csrfToken), method, userAgent.slice(0, 300), now, expiresAt);
		return { session: { id, accountId, authMethod: method, expiresAt, createdAt: now }, token, csrfToken };
	}

	private ensureLocalMatrixAccount(accountId: string, handle: string, now: number): void {
		const userId = `@${handle}:${this.config.matrixServerName}`;
		const existing = this.database.connection.prepare("SELECT account_id FROM matrix_accounts WHERE homeserver = ? AND user_id = ?").get(this.config.matrixServerName, userId) as { account_id: string } | undefined;
		if (existing) {
			if (existing.account_id !== accountId) throw new IdError("MATRIX_ACCOUNT_TAKEN", 409, "This matrix account is already linked.");
		} else {
			this.database.connection.prepare(
				"INSERT INTO matrix_accounts (homeserver, user_id, account_id, linked_at) VALUES (?, ?, ?, ?)"
			).run(this.config.matrixServerName, userId, accountId, now);
		}

		this.database.connection.prepare(`
			INSERT INTO matrix_provisioning_outbox (localpart, display_name, created_at)
			SELECT ?, display_name, ? FROM accounts WHERE id = ?
			ON CONFLICT (localpart) DO UPDATE SET display_name = excluded.display_name, next_attempt_at = 0, last_error = NULL
		`).run(handle, now, accountId);
	}

	private async flushOutbox(): Promise<void> {
		if (!this.mailer) return;
		if (this.mailTask) return this.mailTask;

		const task = this.outbox.deliverPending(this.mailer).then(() => undefined).catch((error) => logger.error("[ID] Email outbox failed:", error));
		this.mailTask = task;
		try {
			await task;
		} finally {
			if (this.mailTask === task) this.mailTask = undefined;
		}
	}

	private async flushProvisioning(): Promise<void> {
		if (!this.provisioner) return;
		if (this.provisioningTask) return this.provisioningTask;

		const provisioner = this.provisioner;
		const task = (async () => {
			const rows = this.database.connection.prepare(`
				SELECT pending.localpart, pending.display_name, pending.attempts
				FROM matrix_provisioning_outbox AS pending
				JOIN handles ON handles.handle = pending.localpart
				JOIN accounts ON accounts.id = handles.account_id
				WHERE pending.next_attempt_at <= ? AND handles.state = 'active' AND accounts.status = 'active'
				ORDER BY pending.created_at ASC, pending.localpart ASC LIMIT ?
			`).all(this.clock(), identityConfiguration.worker.maximumItemsPerBatch) as unknown as Array<{ localpart: string; display_name: string; attempts: number }>;

			for (const row of rows) {
				const current = this.database.connection.prepare(`
					SELECT 1 FROM matrix_provisioning_outbox AS pending
					JOIN handles ON handles.handle = pending.localpart
					JOIN accounts ON accounts.id = handles.account_id
					WHERE pending.localpart = ? AND pending.display_name = ? AND handles.state = 'active' AND accounts.status = 'active'
				`).get(row.localpart, row.display_name);
				if (!current) continue;

				try {
					const result = await provisioner.ensureLocalUser({ localpart: row.localpart, displayName: row.display_name });
					const localUserId = `@${row.localpart}:${this.config.matrixServerName}`;
					const link = this.database.connection.prepare("SELECT account_id, provisioned_at FROM matrix_accounts WHERE homeserver = ? AND user_id = ?").get(this.config.matrixServerName, localUserId) as { account_id: string; provisioned_at: number | null } | undefined;
					if (result.created === false && link && link.provisioned_at === null && row.attempts === 0) {
						this.database.connection.prepare("DELETE FROM matrix_accounts WHERE homeserver = ? AND user_id = ? AND account_id = ?").run(this.config.matrixServerName, localUserId, link.account_id);
						this.database.connection.prepare("DELETE FROM matrix_provisioning_outbox WHERE localpart = ? AND display_name = ?").run(row.localpart, row.display_name);
						logger.error(`[ID] Matrix user @${row.localpart} already existed before FLow ID provisioning; the FLow ID link was removed instead of taking over the account.`);
						continue;
					}
					if (link && link.provisioned_at === null) {
						this.database.connection.prepare("UPDATE matrix_accounts SET provisioned_at = ? WHERE homeserver = ? AND user_id = ? AND account_id = ?").run(this.clock(), this.config.matrixServerName, localUserId, link.account_id);
					}
					this.database.connection.prepare("DELETE FROM matrix_provisioning_outbox WHERE localpart = ? AND display_name = ?").run(row.localpart, row.display_name);
				} catch (error) {
					if (error instanceof InternalApiError && error.status === 409) {
						const localUserId = `@${row.localpart}:${this.config.matrixServerName}`;
						const link = this.database.connection.prepare("SELECT account_id, provisioned_at FROM matrix_accounts WHERE homeserver = ? AND user_id = ?").get(this.config.matrixServerName, localUserId) as { account_id: string; provisioned_at: number | null } | undefined;
						// Only a pending auto-provisioning link (never confirmed) is dropped on refusal; an established link (provisioned, or manually verified via OpenID) keeps its handle-keyed identity and only loses this profile sync.
						if (link && link.provisioned_at === null) this.database.connection.prepare("DELETE FROM matrix_accounts WHERE homeserver = ? AND user_id = ? AND account_id = ?").run(this.config.matrixServerName, localUserId, link.account_id);
						this.database.connection.prepare("DELETE FROM matrix_provisioning_outbox WHERE localpart = ? AND display_name = ?").run(row.localpart, row.display_name);
						if (link && link.provisioned_at !== null) logger.warn(`[ID] Matrix profile sync for @${row.localpart} was refused by the homeserver; the established FLow ID link was kept.`);
						else logger.error(`[ID] Matrix provisioning for @${row.localpart} was refused by the homeserver; the FLow ID link was removed.`);
						continue;
					}
					const delay = Math.min(identityConfiguration.worker.maximumRetryMilliseconds, identityConfiguration.worker.initialRetryMilliseconds * 2 ** Math.min(row.attempts, 10));
					const message = error instanceof Error ? error.message : String(error);
					this.database.connection.prepare("UPDATE matrix_provisioning_outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE localpart = ? AND display_name = ?").run(this.clock() + delay, message.slice(0, 500), row.localpart, row.display_name);
					logger.warn(`[ID] Matrix provisioning for @${row.localpart} will be retried.`);
				}
			}
		})();
		this.provisioningTask = task;
		try {
			await task;
		} finally {
			if (this.provisioningTask === task) this.provisioningTask = undefined;
		}
	}

	private purgeExpiredWork(): void {
		const now = this.clock();
		const connection = this.database.connection;
		connection.prepare("DELETE FROM oauth_states WHERE expires_at <= ?").run(now);
		connection.prepare("DELETE FROM oauth_pending_registrations WHERE expires_at <= ? OR used_at IS NOT NULL").run(now);
		connection.prepare("DELETE FROM oidc_codes WHERE expires_at <= ? OR used_at IS NOT NULL").run(now);
		connection.prepare("DELETE FROM oidc_authorization_requests WHERE expires_at <= ?").run(now);
		connection.prepare("DELETE FROM email_tokens WHERE expires_at <= ? AND used_at IS NULL").run(now);
		connection.prepare("DELETE FROM outbox WHERE sent_at IS NOT NULL AND sent_at <= ?").run(now - 7 * 24 * 60 * 60_000);

		const stale = connection.prepare(
			"SELECT id FROM accounts WHERE status = 'pending' AND email_verified_at IS NULL AND created_at <= ?"
		).all(now - this.config.emailTokenTtlMs) as unknown as Array<{ id: string }>;
		for (const row of stale) {
			this.database.transaction(() => {
				connection.prepare("DELETE FROM email_tokens WHERE account_id = ?").run(row.id);
				connection.prepare("DELETE FROM handles WHERE account_id = ? AND state = 'reserved'").run(row.id);
				connection.prepare("DELETE FROM accounts WHERE id = ? AND status = 'pending' AND email_verified_at IS NULL").run(row.id);
			});
		}
	}

	async processPending(): Promise<void> {
		this.purgeExpiredWork();
		const results = await Promise.allSettled([this.flushOutbox(), this.flushProvisioning()]);
		const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
		if (failures.length > 0) throw new AggregateError(failures.map((failure) => failure.reason), "Pending identity work failed.");
	}

	private buildVerificationEmail(email: string, handle: string | null, link: string): Omit<EmailMessage, "kind" | "to"> {
		const claim = handle ? ` and claim <b style="color:#ffffff;font-weight:600">@${escapeHtml(handle)}</b>` : "";
		const claimText = handle ? ` and claim @${handle}` : "";
		const text = [
			"Confirm your email address to finish creating your FLow ID.",
			"",
			link,
			"",
			"This link expires in 24 hours. If you didn't create an account, you can ignore this email.",
			""
		].join("\n");
		const html = emailShell({
			title: "One more step",
			preheader: `Confirm ${email} to finish creating your FLow ID.`,
			bodyHtml: [
				emailParagraph(`Confirm <b style="color:#ffffff;font-weight:600">${escapeHtml(email)}</b>${claim} to finish creating your account${claimText}.`),
				emailButton(link, "Confirm email address"),
				emailUrl(link)
			].join(""),
			footer: "This link expires in 24 hours. If you didn't create an account, you can ignore this email."
		});
		return { subject: "Confirm your email", text, html };
	}

	private queueVerificationEmail(account: AccountRecord, link: string, now: number): void {
		const message = this.buildVerificationEmail(account.email, account.handle, link);
		this.outbox.enqueue({ kind: "verify_email", to: account.email, ...message, dedupKey: `verify:${sha256(link)}` }, now);
	}

	private queueLoginAlert(account: AccountRecord, method: string, userAgent: string, now: number): void {
		const time = formatUtcTimestamp(now);
		const device = describeDevice(userAgent);
		const friendlyMethod = methodLabel(method);
		const accountLink = `${this.config.webOrigin}/account/`;
		const text = [
			"Your FLow ID was just used to sign in.",
			"",
			`Method: ${friendlyMethod}`,
			`Device: ${device}`,
			`Time: ${time}`,
			"",
			`Review sessions: ${accountLink}`,
			"",
			"If this wasn't you, reset your password and sign out everywhere.",
			""
		].join("\n");
		const html = emailShell({
			title: "New sign-in",
			preheader: "Your FLow ID was just used to sign in.",
			bodyHtml: [
				emailParagraph("Your FLow ID was just used to sign in."),
				emailDetailRows([["METHOD", friendlyMethod], ["DEVICE", device], ["TIME", time]]),
				emailButton(accountLink, "Review sessions"),
				emailParagraph("If this wasn't you, reset your password and sign out everywhere.")
			].join(""),
			footer: "Sent because a new session was created."
		});
		this.outbox.enqueue({
			kind: "login_alert",
			to: account.email,
			subject: "New sign-in to your FLow ID",
			text,
			html
		}, now);
	}

	async signupWithPassword(input: { handle?: unknown; email: unknown; password: unknown }): Promise<AccountRecord> {
		const rawHandle = input.handle;
		const handle = rawHandle === undefined || rawHandle === null || (typeof rawHandle === "string" && rawHandle.trim() === "")
			? null
			: this.normalizeHandle(rawHandle);
		const email = this.normalizeEmail(input.email);
		const password = this.validatePassword(input.password);
		const passwordHash = await hashPassword(password);
		const now = this.clock();
		const id = randomUUID();
		const token = randomToken(32);
		const tokenHash = sha256(token);
		const link = `${this.config.webOrigin}/verify-email?token=${encodeURIComponent(token)}`;

		const account = this.database.transaction(() => {
			const emailTaken = this.database.connection.prepare("SELECT 1 AS found FROM accounts WHERE email = ? OR pending_email = ?").get(email, email);
			if (emailTaken) throw new IdError("EMAIL_TAKEN", 409, "This email address is already in use.");
			if (handle) {
				const handleTaken = this.database.connection.prepare("SELECT 1 AS found FROM handles WHERE handle = ?").get(handle);
				if (handleTaken) throw new IdError("HANDLE_TAKEN", 409, "This handle is unavailable.");
			}

			this.database.connection.prepare(
				"INSERT INTO accounts (id, email, password_hash, display_name, bio, public_enabled, status, created_at) VALUES (?, ?, ?, ?, '', 0, 'pending', ?)"
			).run(id, email, passwordHash, handle ?? "FLow user", now);
			if (handle) {
				this.database.connection.prepare("INSERT INTO handles (handle, account_id, state, created_at) VALUES (?, ?, 'reserved', ?)").run(handle, id, now);
			}
			this.database.connection.prepare("INSERT INTO email_tokens (token_hash, account_id, purpose, expires_at, created_at) VALUES (?, ?, 'verify_email', ?, ?)").run(tokenHash, id, now + this.config.emailTokenTtlMs, now);

			const created = this.findAccountById(id);
			if (!created) throw new Error("Account creation failed.");
			this.queueVerificationEmail(created, link, now);
			return created;
		});

		await this.flushOutbox();
		return account;
	}

	async resendVerification(rawEmail: unknown): Promise<void> {
		const email = this.normalizeEmail(rawEmail);
		const now = this.clock();
		const account = this.findAccountByEmail(email);
		if (!account || account.status !== "pending" || account.emailVerifiedAt !== null) return;

		const latest = this.database.connection.prepare(
			"SELECT created_at FROM email_tokens WHERE account_id = ? AND purpose = 'verify_email' ORDER BY created_at DESC LIMIT 1"
		).get(account.id) as { created_at: number } | undefined;
		if (latest && now - latest.created_at < 60_000) return;

		const token = randomToken(32);
		const tokenHash = sha256(token);
		const link = `${this.config.webOrigin}/verify-email?token=${encodeURIComponent(token)}`;
		this.database.transaction(() => {
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE account_id = ? AND purpose = 'verify_email' AND used_at IS NULL").run(now, account.id);
			this.database.connection.prepare("INSERT INTO email_tokens (token_hash, account_id, purpose, expires_at, created_at) VALUES (?, ?, 'verify_email', ?, ?)").run(tokenHash, account.id, now + this.config.emailTokenTtlMs, now);
			this.queueVerificationEmail(account, link, now);
		});
		await this.flushOutbox();
	}

	async verifyEmail(token: unknown, userAgent = ""): Promise<{ account: AccountRecord; issued: IssuedSession | null; handleToken?: string }> {
		if (typeof token !== "string" || token.length < 20 || token.length > 256) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
		const now = this.clock();
		const tokenHash = sha256(token);
		const provision: { value: { handle: string; displayName: string } | null } = { value: null };

		const result = this.database.transaction(() => {
			const row = this.database.connection.prepare("SELECT account_id, purpose, expires_at, used_at FROM email_tokens WHERE token_hash = ?").get(tokenHash) as { account_id: string; purpose: string; expires_at: number; used_at: number | null } | undefined;
			if (!row || row.purpose !== "verify_email" || row.used_at !== null || row.expires_at <= now) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");

			const account = this.findAccountById(row.account_id);
			if (!account || account.status !== "pending") throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
			if (account.emailVerifiedAt !== null) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");

			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE token_hash = ?").run(now, tokenHash);

			if (account.handle === null) {
				this.database.connection.prepare("UPDATE accounts SET email_verified_at = ?, email_source = 'email' WHERE id = ?").run(now, account.id);
				const handleToken = randomToken(32);
				this.database.connection.prepare("INSERT INTO email_tokens (token_hash, account_id, purpose, expires_at, created_at) VALUES (?, ?, 'claim_handle', ?, ?)").run(sha256(handleToken), account.id, now + this.config.handleTokenTtlMs, now);
				const updated = this.findAccountById(account.id);
				if (!updated) throw new Error("Email verification failed.");
				return { account: updated, issued: null, handleToken };
			}

			this.database.connection.prepare("UPDATE accounts SET status = 'active', email_verified_at = ?, email_source = 'email' WHERE id = ?").run(now, account.id);
			this.database.connection.prepare("UPDATE handles SET state = 'active' WHERE account_id = ?").run(account.id);
			this.ensureLocalMatrixAccount(account.id, account.handle, now);
			const issued = this.insertSession(account.id, "email", userAgent, now);
			const active = this.findAccountById(account.id);
			if (!active) throw new Error("Account activation failed.");
			this.queueLoginAlert(active, "email", userAgent, now);
			provision.value = { handle: account.handle, displayName: active.displayName };
			return { account: active, issued };
		});

		if (provision.value) await this.flushProvisioning();
		await this.flushOutbox();
		return result;
	}

	async claimHandle(input: { token: unknown; handle: unknown }, userAgent = ""): Promise<{ account: AccountRecord; issued: IssuedSession }> {
		if (typeof input.token !== "string" || input.token.length < 20 || input.token.length > 256) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
		const handle = this.normalizeHandle(input.handle);
		const now = this.clock();
		const tokenHash = sha256(input.token);
		const provision: { value: { handle: string; displayName: string } | null } = { value: null };

		const result = this.database.transaction(() => {
			const row = this.database.connection.prepare("SELECT account_id, purpose, expires_at, used_at FROM email_tokens WHERE token_hash = ?").get(tokenHash) as { account_id: string; purpose: string; expires_at: number; used_at: number | null } | undefined;
			if (!row || row.purpose !== "claim_handle" || row.used_at !== null || row.expires_at <= now) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");

			const account = this.findAccountById(row.account_id);
			if (!account || account.status !== "pending" || account.handle !== null || account.emailVerifiedAt === null) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
			const handleTaken = this.database.connection.prepare("SELECT 1 AS found FROM handles WHERE handle = ?").get(handle);
			if (handleTaken) throw new IdError("HANDLE_TAKEN", 409, "This handle is unavailable.");

			this.database.connection.prepare("INSERT INTO handles (handle, account_id, state, created_at) VALUES (?, ?, 'active', ?)").run(handle, account.id, now);
			this.database.connection.prepare("UPDATE accounts SET status = 'active', display_name = CASE WHEN display_name = 'FLow user' THEN ? ELSE display_name END WHERE id = ?").run(handle, account.id);
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE account_id = ? AND purpose = 'claim_handle' AND used_at IS NULL").run(now, account.id);
			this.ensureLocalMatrixAccount(account.id, handle, now);
			const issued = this.insertSession(account.id, "email", userAgent, now);
			const active = this.findAccountById(account.id);
			if (!active) throw new Error("Account activation failed.");
			this.queueLoginAlert(active, "email", userAgent, now);
			provision.value = { handle, displayName: active.displayName };
			return { account: active, issued };
		});

		if (provision.value) await this.flushProvisioning();
		await this.flushOutbox();
		return result;
	}

	async createOAuthAccount(input: { provider: ExternalProvider; subject: string; username: string | null; email: string; handle: unknown }, userAgent = ""): Promise<{ account: AccountRecord; issued: IssuedSession }> {
		const handle = this.normalizeHandle(input.handle);
		const email = this.normalizeEmail(input.email);
		if (!externalProviders.has(input.provider)) throw invalidInput("Unsupported sign-in provider.");
		const subject = input.subject.trim();
		if (subject.length < 1 || subject.length > 200) throw invalidInput("Invalid provider identity.");
		const now = this.clock();
		const id = randomUUID();
		const provision: { value: { handle: string; displayName: string } | null } = { value: null };

		const result = this.database.transaction(() => {
			const identityTaken = this.database.connection.prepare("SELECT 1 AS found FROM external_identities WHERE provider = ? AND subject = ?").get(input.provider, subject);
			if (identityTaken) throw new IdError("IDENTITY_TAKEN", 409, "This sign-in method is already linked to another account.");
			const handleTaken = this.database.connection.prepare("SELECT 1 AS found FROM handles WHERE handle = ?").get(handle);
			if (handleTaken) throw new IdError("HANDLE_TAKEN", 409, "This handle is unavailable.");
			const emailTaken = this.database.connection.prepare("SELECT 1 AS found FROM accounts WHERE email = ? OR pending_email = ?").get(email, email);
			if (emailTaken) throw new IdError("EMAIL_TAKEN", 409, "This email address is already in use.");

			this.database.connection.prepare(
				"INSERT INTO accounts (id, email, email_verified_at, email_source, password_hash, display_name, bio, public_enabled, status, created_at) VALUES (?, ?, ?, ?, NULL, ?, '', 0, 'active', ?)"
			).run(id, email, now, input.provider, handle, now);
			this.database.connection.prepare("INSERT INTO handles (handle, account_id, state, created_at) VALUES (?, ?, 'active', ?)").run(handle, id, now);
			this.database.connection.prepare("INSERT INTO external_identities (provider, subject, account_id, username, created_at) VALUES (?, ?, ?, ?, ?)").run(input.provider, subject, id, input.username?.slice(0, 200) ?? null, now);
			this.ensureLocalMatrixAccount(id, handle, now);
			const issued = this.insertSession(id, input.provider, userAgent, now);
			const active = this.findAccountById(id);
			if (!active) throw new Error("Account creation failed.");
			this.queueLoginAlert(active, input.provider, userAgent, now);
			provision.value = { handle, displayName: active.displayName };
			return { account: active, issued };
		});

		if (provision.value) await this.flushProvisioning();
		await this.flushOutbox();
		return result;
	}

	async signInWithExternalIdentity(input: { provider: ExternalProvider; subject: string; username: string | null }, userAgent = ""): Promise<{ account: AccountRecord; issued: IssuedSession } | null> {
		if (!externalProviders.has(input.provider)) return null;
		const row = this.database.connection.prepare(
			"SELECT account_id FROM external_identities WHERE provider = ? AND subject = ?"
		).get(input.provider, input.subject) as { account_id: string } | undefined;
		if (!row) return null;
		const account = this.findAccountById(row.account_id);
		if (!account || account.status !== "active") throw new IdError("ACCOUNT_CLOSED", 403, "This account is no longer active.");
		const now = this.clock();
		if (input.username !== null) {
			this.database.connection.prepare("UPDATE external_identities SET username = ? WHERE provider = ? AND subject = ?").run(input.username.slice(0, 200), input.provider, input.subject);
		}
		const issued = this.insertSession(account.id, input.provider, userAgent, now);
		this.queueLoginAlert(account, input.provider, userAgent, now);
		await this.flushOutbox();
		return { account, issued };
	}

	linkExternalIdentity(accountId: string, input: { provider: ExternalProvider; subject: string; username: string | null }): ExternalIdentityRecord {
		const account = this.requireActiveAccount(accountId);
		if (!externalProviders.has(input.provider)) throw invalidInput("Unsupported sign-in provider.");
		const subject = input.subject.trim();
		if (subject.length < 1 || subject.length > 200) throw invalidInput("Invalid provider identity.");
		const now = this.clock();

		return this.database.transaction(() => {
			const existingBySubject = this.database.connection.prepare(
				"SELECT account_id, username, created_at FROM external_identities WHERE provider = ? AND subject = ?"
			).get(input.provider, subject) as { account_id: string; username: string | null; created_at: number } | undefined;
			if (existingBySubject) {
				if (existingBySubject.account_id === account.id) {
					if (input.username !== null) this.database.connection.prepare("UPDATE external_identities SET username = ? WHERE provider = ? AND subject = ?").run(input.username.slice(0, 200), input.provider, subject);
					return { provider: input.provider, username: input.username ?? existingBySubject.username, createdAt: existingBySubject.created_at };
				}
				throw new IdError("IDENTITY_TAKEN", 409, "This sign-in method is already linked to another account.");
			}

			const existingOnAccount = this.database.connection.prepare("SELECT 1 AS found FROM external_identities WHERE account_id = ? AND provider = ?").get(account.id, input.provider);
			if (existingOnAccount) throw new IdError("IDENTITY_TAKEN", 409, "Another account of this provider is already linked.");

			this.database.connection.prepare("INSERT INTO external_identities (provider, subject, account_id, username, created_at) VALUES (?, ?, ?, ?, ?)").run(input.provider, subject, account.id, input.username?.slice(0, 200) ?? null, now);
			return { provider: input.provider, username: input.username, createdAt: now };
		});
	}

	listExternalIdentities(accountId: string): ExternalIdentityRecord[] {
		const rows = this.database.connection.prepare(
			"SELECT provider, username, created_at FROM external_identities WHERE account_id = ? ORDER BY provider ASC"
		).all(accountId) as unknown as Array<{ provider: string; username: string | null; created_at: number }>;
		return rows
			.filter((row) => externalProviders.has(row.provider))
			.map((row) => ({ provider: row.provider as ExternalProvider, username: row.username, createdAt: row.created_at }));
	}

	unlinkExternalIdentity(accountId: string, provider: string): void {
		const account = this.requireActiveAccount(accountId);
		if (!externalProviders.has(provider)) throw new IdError("NOT_FOUND", 404, "Sign-in method not found.");
		this.database.transaction(() => {
			const existing = this.database.connection.prepare("SELECT 1 AS found FROM external_identities WHERE account_id = ? AND provider = ?").get(account.id, provider);
			if (!existing) throw new IdError("NOT_FOUND", 404, "Sign-in method not found.");
			const otherIdentities = this.database.connection.prepare("SELECT COUNT(*) AS count FROM external_identities WHERE account_id = ? AND provider <> ?").get(account.id, provider) as { count: number };
			if (account.passwordHash === null && Number(otherIdentities.count) === 0) {
				throw new IdError("LAST_SIGN_IN_METHOD", 409, "Keep at least one way to sign in.");
			}
			this.database.connection.prepare("DELETE FROM external_identities WHERE account_id = ? AND provider = ?").run(account.id, provider);
		});
	}

	async signInWithPassword(input: { email: unknown; password: unknown }, userAgent = ""): Promise<{ account: AccountRecord; issued: IssuedSession }> {
		const email = this.normalizeEmail(input.email);
		if (typeof input.password !== "string" || input.password.length === 0) throw new IdError("INVALID_CREDENTIALS", 401, "Incorrect email or password.");
		const now = this.clock();
		const account = this.findAccountByEmail(email);

		if (!account || account.passwordHash === null) {
			this.dummyHash ??= hashPassword(randomToken(16));
			await verifyPassword(input.password, await this.dummyHash);
			throw new IdError("INVALID_CREDENTIALS", 401, "Incorrect email or password.");
		}

		const valid = await verifyPassword(input.password, account.passwordHash);
		if (!valid) throw new IdError("INVALID_CREDENTIALS", 401, "Incorrect email or password.");
		if (account.status === "pending") {
			if (account.emailVerifiedAt !== null && account.handle === null) throw new IdError("HANDLE_REQUIRED", 403, "Choose your handle to finish creating your account.");
			throw new IdError("EMAIL_NOT_VERIFIED", 403, "Confirm your email before signing in.");
		}
		if (account.status === "closed") throw new IdError("INVALID_CREDENTIALS", 401, "Incorrect email or password.");

		const issued = this.insertSession(account.id, "password", userAgent, now);
		this.queueLoginAlert(account, "password", userAgent, now);
		await this.flushOutbox();
		return { account, issued };
	}

	async requestPasswordReset(rawEmail: unknown): Promise<void> {
		const email = this.normalizeEmail(rawEmail);
		const account = this.findAccountByEmail(email);
		if (!account || account.status !== "active") return;

		const now = this.clock();
		const latest = this.database.connection.prepare(
			"SELECT created_at FROM email_tokens WHERE account_id = ? AND purpose = 'reset_password' ORDER BY created_at DESC LIMIT 1"
		).get(account.id) as { created_at: number } | undefined;
		if (latest && now - latest.created_at < 60_000) return;
		const token = randomToken(32);
		const tokenHash = sha256(token);
		const link = `${this.config.webOrigin}/reset-password?token=${encodeURIComponent(token)}`;
		const text = [
			`We received a request to reset the password for @${account.handle ?? account.displayName}.`,
			"",
			link,
			"",
			"This link expires in 30 minutes. If you didn't ask for this, ignore this email. Nothing has changed.",
			"",
			"This link can only be used once. Resetting your password signs out every FLow ID session.",
			""
		].join("\n");
		const html = emailShell({
			title: "Choose a new password",
			preheader: `Reset the password for @${account.handle ?? account.displayName}.`,
			bodyHtml: [
				emailParagraph(`We received a request to reset the password for <b style="color:#ffffff;font-weight:600">@${escapeHtml(account.handle ?? account.displayName)}</b>.`),
				emailButton(link, "Choose a new password"),
				emailUrl(link),
				emailParagraph("This link expires in 30 minutes. If you didn't ask for this, ignore this email. Nothing has changed.")
			].join(""),
			footer: "This link can only be used once. Resetting your password signs out every FLow ID session."
		});

		this.database.transaction(() => {
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE account_id = ? AND purpose = 'reset_password' AND used_at IS NULL").run(now, account.id);
			this.database.connection.prepare("INSERT INTO email_tokens (token_hash, account_id, purpose, expires_at, created_at) VALUES (?, ?, 'reset_password', ?, ?)").run(tokenHash, account.id, now + this.config.passwordResetTtlMs, now);
			this.outbox.enqueue({
				kind: "reset_password",
				to: account.email,
				subject: "Choose a new password",
				text,
				html,
				dedupKey: `reset:${tokenHash}`
			}, now);
		});
		await this.flushOutbox();
	}

	async resetPassword(token: unknown, newPassword: unknown): Promise<void> {
		if (typeof token !== "string" || token.length < 20 || token.length > 256) throw new IdError("INVALID_TOKEN", 400, "This reset link is invalid or has expired.");
		const password = this.validatePassword(newPassword);
		const now = this.clock();
		const tokenHash = sha256(token);
		const existing = this.database.connection.prepare("SELECT account_id, purpose, expires_at, used_at FROM email_tokens WHERE token_hash = ?").get(tokenHash) as { account_id: string; purpose: string; expires_at: number; used_at: number | null } | undefined;
		if (!existing || existing.purpose !== "reset_password" || existing.used_at !== null || existing.expires_at <= now) throw new IdError("INVALID_TOKEN", 400, "This reset link is invalid or has expired.");
		const passwordHash = await hashPassword(password);

		this.database.transaction(() => {
			const row = this.database.connection.prepare("SELECT account_id, purpose, expires_at, used_at FROM email_tokens WHERE token_hash = ?").get(tokenHash) as { account_id: string; purpose: string; expires_at: number; used_at: number | null } | undefined;
			if (!row || row.purpose !== "reset_password" || row.used_at !== null || row.expires_at <= now) throw new IdError("INVALID_TOKEN", 400, "This reset link is invalid or has expired.");
			const account = this.findAccountById(row.account_id);
			if (!account || account.status !== "active") throw new IdError("INVALID_TOKEN", 400, "This reset link is invalid or has expired.");
			this.database.connection.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?").run(passwordHash, account.id);
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE token_hash = ?").run(now, tokenHash);
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE account_id = ? AND purpose = 'reset_password' AND used_at IS NULL").run(now, account.id);
			this.database.connection.prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").run(now, account.id);
		});
	}

	async setPassword(accountId: string, input: { currentPassword?: unknown; password: unknown }, currentSessionId: string | null = null): Promise<AccountRecord> {
		const account = this.requireActiveAccount(accountId);
		const password = this.validatePassword(input.password);
		if (account.passwordHash !== null) {
			if (typeof input.currentPassword !== "string" || input.currentPassword.length === 0) throw new IdError("INVALID_CREDENTIALS", 401, "Current password is incorrect.");
			const valid = await verifyPassword(input.currentPassword, account.passwordHash);
			if (!valid) throw new IdError("INVALID_CREDENTIALS", 401, "Current password is incorrect.");
		}
		const passwordHash = await hashPassword(password);
		const now = this.clock();
		this.database.transaction(() => {
			this.database.connection.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?").run(passwordHash, account.id);
			if (currentSessionId) {
				this.database.connection.prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND id <> ? AND revoked_at IS NULL").run(now, account.id, currentSessionId);
			} else {
				this.database.connection.prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").run(now, account.id);
			}
		});
		const updated = this.findAccountById(account.id);
		if (!updated) throw new Error("Password update failed.");
		return updated;
	}

	async requestEmailChange(accountId: string, rawEmail: unknown, currentPassword?: unknown): Promise<void> {
		const account = this.requireActiveAccount(accountId);
		if (account.passwordHash !== null) {
			if (typeof currentPassword !== "string" || currentPassword.length === 0) throw new IdError("INVALID_CREDENTIALS", 401, "Current password is incorrect.");
			const valid = await verifyPassword(currentPassword, account.passwordHash);
			if (!valid) throw new IdError("INVALID_CREDENTIALS", 401, "Current password is incorrect.");
		}
		const email = this.normalizeEmail(rawEmail);
		if (email === account.email) throw invalidInput("This is already your email address.");
		const taken = this.database.connection.prepare("SELECT 1 AS found FROM accounts WHERE (email = ? OR pending_email = ?) AND id <> ?").get(email, email, account.id);
		if (taken) throw new IdError("EMAIL_TAKEN", 409, "This email address is already in use.");

		const now = this.clock();
		const token = randomToken(32);
		const tokenHash = sha256(token);
		const link = `${this.config.webOrigin}/verify-email?token=${encodeURIComponent(token)}&change=1`;
		const text = [
			"Confirm your new email address for your FLow ID.",
			"",
			link,
			"",
			"This link expires in 24 hours. If you didn't ask for this change, you can ignore this email.",
			""
		].join("\n");
		const html = emailShell({
			title: "Confirm your new email",
			preheader: `Confirm ${email} for your FLow ID.`,
			bodyHtml: [
				emailParagraph(`Confirm <b style="color:#ffffff;font-weight:600">${escapeHtml(email)}</b> as the new email address for <b style="color:#ffffff;font-weight:600">@${escapeHtml(account.handle ?? account.displayName)}</b>.`),
				emailButton(link, "Confirm email address"),
				emailUrl(link)
			].join(""),
			footer: "This link expires in 24 hours. If you didn't ask for this change, you can ignore this email."
		});

		this.database.transaction(() => {
			this.database.connection.prepare("UPDATE accounts SET pending_email = ? WHERE id = ?").run(email, account.id);
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE account_id = ? AND purpose = 'change_email' AND used_at IS NULL").run(now, account.id);
			this.database.connection.prepare("INSERT INTO email_tokens (token_hash, account_id, purpose, expires_at, created_at) VALUES (?, ?, 'change_email', ?, ?)").run(tokenHash, account.id, now + this.config.emailTokenTtlMs, now);
			this.outbox.enqueue({
				kind: "change_email",
				to: email,
				subject: "Confirm your new email",
				text,
				html,
				dedupKey: `change:${tokenHash}`
			}, now);
			this.outbox.enqueue({
				kind: "change_email",
				to: account.email,
				subject: "Email change requested",
				text: "An email change was requested for your FLow ID. If you didn't ask for this, secure your account now: reset your password and revoke other sessions. If you did ask for this, ignore this email.",
				dedupKey: `change-notice:${tokenHash}`
			}, now);
		});
		await this.flushOutbox();
	}

	verifyEmailChange(token: unknown): AccountRecord {
		if (typeof token !== "string" || token.length < 20 || token.length > 256) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
		const now = this.clock();
		const tokenHash = sha256(token);
		return this.database.transaction(() => {
			const row = this.database.connection.prepare("SELECT account_id, purpose, expires_at, used_at FROM email_tokens WHERE token_hash = ?").get(tokenHash) as { account_id: string; purpose: string; expires_at: number; used_at: number | null } | undefined;
			if (!row || row.purpose !== "change_email" || row.used_at !== null || row.expires_at <= now) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
			const raw = this.database.connection.prepare(`${accountSelect} WHERE a.id = ?`).get(row.account_id) as unknown as AccountRow | undefined;
			const account = raw ? toAccount(raw) : null;
			const pendingEmail = raw?.pending_email ?? null;
			if (!account || account.status !== "active" || account.handle === null || pendingEmail === null) throw new IdError("INVALID_TOKEN", 400, "This confirmation link is invalid or has expired.");
			const taken = this.database.connection.prepare("SELECT 1 AS found FROM accounts WHERE email = ? AND id <> ?").get(pendingEmail, account.id);
			if (taken) throw new IdError("EMAIL_TAKEN", 409, "This email address is already in use.");
			const previousEmail = account.email;
			this.database.connection.prepare("UPDATE accounts SET email = ?, pending_email = NULL, email_verified_at = ?, email_source = 'email' WHERE id = ?").run(pendingEmail, now, account.id);
			this.database.connection.prepare("UPDATE email_tokens SET used_at = ? WHERE token_hash = ?").run(now, tokenHash);
			this.database.connection.prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").run(now, account.id);
			this.outbox.enqueue({
				kind: "change_email",
				to: previousEmail,
				subject: "Email address changed",
				text: "The email address of your FLow ID was changed. If you didn't do this, reset your password immediately and contact support.",
				dedupKey: `changed:${tokenHash}`
			}, now);
			const updated = this.findAccountById(account.id);
			if (!updated) throw new Error("Email update failed.");
			return updated;
		});
	}

	checkHandle(rawHandle: unknown): HandleAvailability {
		if (typeof rawHandle !== "string" || rawHandle.trim() === "") return { handle: "", available: false, reason: "invalid" };
		const handle = rawHandle.trim().toLowerCase();
		if (!handlePattern.test(handle)) return { handle, available: false, reason: "invalid" };
		if (this.config.reservedHandles.has(handle)) return { handle, available: false, reason: "reserved" };
		const taken = this.database.connection.prepare("SELECT 1 AS found FROM handles WHERE handle = ?").get(handle);
		if (taken) return { handle, available: false, reason: "taken" };
		return { handle, available: true };
	}

	getAuthenticatedSession(token: string | undefined): AuthenticatedSession | null {
		if (!token) return null;
		const now = this.clock();
		const row = this.database.connection.prepare(
			"SELECT id, account_id, auth_method, created_at, expires_at FROM sessions WHERE token_hash = ? AND revoked_at IS NULL AND expires_at > ?"
		).get(sha256(token), now) as { id: string; account_id: string; auth_method: string; created_at: number; expires_at: number } | undefined;
		if (!row) return null;
		const account = this.findAccountById(row.account_id);
		if (!account || account.status !== "active") return null;
		return {
			account,
			session: { id: row.id, accountId: row.account_id, authMethod: row.auth_method, createdAt: row.created_at, expiresAt: row.expires_at }
		};
	}

	sessionCsrfHash(sessionId: string): string | null {
		const row = this.database.connection.prepare("SELECT csrf_hash FROM sessions WHERE id = ? AND revoked_at IS NULL").get(sessionId) as { csrf_hash: string } | undefined;
		return row?.csrf_hash ?? null;
	}

	signOut(token: string | undefined): void {
		if (!token) return;
		this.database.connection.prepare("UPDATE sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").run(this.clock(), sha256(token));
	}

	listSessions(accountId: string, currentSessionId: string | null): SessionInfo[] {
		const now = this.clock();
		const rows = this.database.connection.prepare(
			"SELECT id, account_id, auth_method, user_agent, created_at, expires_at FROM sessions WHERE account_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id DESC"
		).all(accountId, now) as unknown as Array<{ id: string; account_id: string; auth_method: string; user_agent: string; created_at: number; expires_at: number }>;
		return rows.map((row) => ({
			id: row.id,
			accountId: row.account_id,
			authMethod: row.auth_method,
			userAgent: row.user_agent,
			createdAt: row.created_at,
			expiresAt: row.expires_at,
			current: row.id === currentSessionId
		}));
	}

	revokeSession(accountId: string, sessionId: string): boolean {
		const result = this.database.connection.prepare(
			"UPDATE sessions SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL"
		).run(this.clock(), sessionId, accountId);
		return Number(result.changes) > 0;
	}

	revokeAllSessions(accountId: string): number {
		const result = this.database.connection.prepare(
			"UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL"
		).run(this.clock(), accountId);
		return Number(result.changes);
	}

	updateProfile(accountId: string, input: { displayName?: unknown; bio?: unknown; publicEnabled?: unknown }): AccountRecord {
		const account = this.requireActiveAccount(accountId);

		let displayName = account.displayName;
		if (input.displayName !== undefined) {
			displayName = cleanText(input.displayName, "Display name");
			if (displayName.length < 1 || displayName.length > 64) throw invalidInput("Display name must be between 1 and 64 characters.");
		}
		let bio = account.bio;
		if (input.bio !== undefined) {
			bio = cleanText(input.bio, "Bio");
			if (bio.length > 280) throw invalidInput("Bio must be 280 characters or fewer.");
		}
		let publicEnabled = account.publicEnabled;
		if (input.publicEnabled !== undefined) {
			if (typeof input.publicEnabled !== "boolean") throw invalidInput("publicEnabled must be a boolean.");
			publicEnabled = input.publicEnabled;
		}

		this.database.connection.prepare("UPDATE accounts SET display_name = ?, bio = ?, public_enabled = ? WHERE id = ?").run(displayName, bio, publicEnabled ? 1 : 0, account.id);
		if (displayName !== account.displayName && account.handle !== null) {
			this.ensureLocalMatrixAccount(account.id, account.handle, this.clock());
			void this.flushProvisioning().catch((error) => logger.error("[ID] Matrix provisioning flush failed:", error));
		}
		const updated = this.findAccountById(account.id);
		if (!updated) throw new Error("Profile update failed.");
		return updated;
	}

	getPublicProfile(rawHandle: unknown): PublicProfile | null {
		if (typeof rawHandle !== "string") return null;
		const handle = rawHandle.trim().toLowerCase();
		if (!handlePattern.test(handle)) return null;
		const row = this.database.connection.prepare(
			"SELECT h.handle, a.display_name, a.bio FROM handles h JOIN accounts a ON a.id = h.account_id WHERE h.handle = ? AND h.state = 'active' AND a.status = 'active' AND a.public_enabled = 1"
		).get(handle) as { handle: string; display_name: string; bio: string } | undefined;
		return row ? { handle: row.handle, displayName: row.display_name, bio: row.bio } : null;
	}

	listMatrixAccounts(accountId: string): MatrixAccountRecord[] {
		const rows = this.database.connection.prepare(
			"SELECT homeserver, user_id, linked_at FROM matrix_accounts WHERE account_id = ? ORDER BY (homeserver = ?) DESC, linked_at ASC, user_id ASC"
		).all(accountId, this.config.matrixServerName) as unknown as Array<{ homeserver: string; user_id: string; linked_at: number }>;
		return rows.map((row) => ({ homeserver: row.homeserver, userId: row.user_id, linkedAt: row.linked_at }));
	}

	linkMatrixAccount(accountId: string, input: { homeserver: string; userId: string }): MatrixAccountRecord {
		const account = this.requireActiveAccount(accountId);
		const homeserver = input.homeserver.trim().toLowerCase();
		const userId = input.userId.trim();
		if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(homeserver)) throw invalidInput("Enter a valid homeserver.");
		if (!/^@[^:\s]+:[^\s]+$/.test(userId)) throw invalidInput("Enter a valid Matrix user ID.");
		const userIdServer = userId.slice(userId.indexOf(":") + 1).toLowerCase();
		if (userIdServer !== homeserver) throw invalidInput("The Matrix user ID does not belong to this homeserver.");
		const now = this.clock();
		const localUserId = account.handle ? `@${account.handle}:${this.config.matrixServerName}` : null;
		const isLocal = localUserId !== null && homeserver === this.config.matrixServerName && userId.toLowerCase() === localUserId.toLowerCase();

		return this.database.transaction(() => {
			const existing = this.database.connection.prepare("SELECT account_id, linked_at, provisioned_at FROM matrix_accounts WHERE homeserver = ? AND user_id = ?").get(homeserver, userId) as { account_id: string; linked_at: number; provisioned_at: number | null } | undefined;
			if (existing) {
				if (existing.account_id !== account.id) throw new IdError("MATRIX_ACCOUNT_TAKEN", 409, "This Matrix account is already linked to another FLow ID.");
				if (isLocal && existing.provisioned_at === null) this.database.connection.prepare("UPDATE matrix_accounts SET provisioned_at = ? WHERE homeserver = ? AND user_id = ? AND account_id = ?").run(now, homeserver, userId, account.id);
				return { homeserver, userId, linkedAt: existing.linked_at };
			}
			this.database.connection.prepare("INSERT INTO matrix_accounts (homeserver, user_id, account_id, linked_at, provisioned_at) VALUES (?, ?, ?, ?, ?)").run(homeserver, userId, account.id, now, isLocal ? now : null);
			return { homeserver, userId, linkedAt: now };
		});
	}

	unlinkMatrixAccount(accountId: string, input: { homeserver: string; userId: string }): void {
		const account = this.requireActiveAccount(accountId);
		const homeserver = input.homeserver.trim().toLowerCase();
		const userId = input.userId.trim();
		const localUserId = account.handle ? `@${account.handle}:${this.config.matrixServerName}` : null;
		if (homeserver === this.config.matrixServerName && userId === localUserId) throw new IdError("CANNOT_UNLINK_LOCAL", 409, "Your FLow account is created automatically and stays linked.");
		const result = this.database.connection.prepare("DELETE FROM matrix_accounts WHERE account_id = ? AND homeserver = ? AND user_id = ?").run(account.id, homeserver, userId);
		if (Number(result.changes) === 0) throw new IdError("NOT_FOUND", 404, "Matrix account not found.");
	}

	async closeAccountWithPassword(accountId: string, currentPassword?: unknown): Promise<void> {
		const account = this.requireActiveAccount(accountId);
		if (account.passwordHash !== null) {
			if (typeof currentPassword !== "string" || currentPassword.length === 0) throw new IdError("INVALID_CREDENTIALS", 401, "Current password is incorrect.");
			const valid = await verifyPassword(currentPassword, account.passwordHash);
			if (!valid) throw new IdError("INVALID_CREDENTIALS", 401, "Current password is incorrect.");
		}
		this.closeAccount(accountId);
	}

	closeAccount(accountId: string): void {
		const now = this.clock();
		this.database.transaction(() => {
			const account = this.findAccountById(accountId);
			if (!account) throw new IdError("NOT_FOUND", 404, "Account not found.");
			if (account.handle) this.database.connection.prepare("DELETE FROM matrix_provisioning_outbox WHERE localpart = ?").run(account.handle);
			const anonymizedEmail = `closed+${account.id}@invalid.local`;
			this.database.connection.prepare(
				"UPDATE accounts SET status = 'closed', closed_at = ?, email = ?, pending_email = NULL, email_verified_at = NULL, email_source = NULL, password_hash = NULL, display_name = 'Closed account', bio = '', public_enabled = 0 WHERE id = ?"
			).run(now, anonymizedEmail, account.id);
			this.database.connection.prepare("UPDATE handles SET state = 'tombstone', tombstoned_at = ? WHERE account_id = ?").run(now, account.id);
			this.database.connection.prepare("UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL").run(now, account.id);
			this.database.connection.prepare("DELETE FROM email_tokens WHERE account_id = ?").run(account.id);
			this.database.connection.prepare("DELETE FROM external_identities WHERE account_id = ?").run(account.id);
			this.database.connection.prepare("DELETE FROM matrix_accounts WHERE account_id = ?").run(account.id);
		});
	}
}
