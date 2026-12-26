import path from "node:path";

import { configuration as sharedConfiguration } from "../config.ts";
import { Freezer } from "../shared/freezer.ts";

export const identityConfiguration = Freezer.deepFreeze({
	request: {
		maximumJsonBytes: 64 * 1024,
		maximumFormBytes: 32 * 1024
	},
	smtp: {
		host: "smtp.mail.me.com",
		port: 587,
		secure: false,
		requireTls: true,
		replyTo: "contact@wixonic.fr",
		from: "FLow ID <no-reply@id.flow.wixonic.fr>",
		helo: `id.${sharedConfiguration.serverName}`,
		timeoutMs: 15_000,
		rejectUnauthorized: true
	},
	worker: {
		intervalMilliseconds: 30_000,
		maximumItemsPerBatch: 20,
		initialRetryMilliseconds: 30_000,
		maximumRetryMilliseconds: 60 * 60_000,
		provisioningTimeoutMilliseconds: 5_000
	}
});

export type OAuthProviderName = "discord" | "github";

export interface OAuthProviderSettings {
	readonly clientId: string;
	readonly clientSecret: string;
	readonly redirectUri?: string;
	readonly authorizeUrl?: string;
	readonly tokenUrl?: string;
	readonly userUrl?: string;
	readonly emailsUrl?: string;
	readonly scopes?: readonly string[];
}

export interface IdConfig {
	readonly databasePath: string;
	readonly oidcSigningKeyPath: string;
	readonly webOrigin: string;
	readonly issuer: string;
	readonly matrixServerName: string;
	readonly secureCookies: boolean;
	readonly sessionCookieName: string;
	readonly csrfCookieName: string;
	readonly oauthPendingCookieName: string;
	readonly oauthStateCookieName: string;
	readonly sessionTtlMs: number;
	readonly emailTokenTtlMs: number;
	readonly passwordResetTtlMs: number;
	readonly handleTokenTtlMs: number;
	readonly oauthStateTtlMs: number;
	readonly oauthPendingTtlMs: number;
	readonly oidcCodeTtlMs: number;
	readonly oidcTokenTtlMs: number;
	readonly oidcConsentTtlMs: number;
	readonly passwordMinLength: number;
	readonly passwordMaxLength: number;
	readonly reservedHandles: ReadonlySet<string>;
	readonly oauthProviders: Partial<Record<OAuthProviderName, OAuthProviderSettings>>;
}

const defaultReservedHandles = [
	"admin",
	"administrator",
	"api",
	"auth",
	"bot",
	"bridge",
	"concierge",
	"discord",
	"embed",
	"flow",
	"flowid",
	"help",
	"id",
	"login",
	"matrix",
	"moderator",
	"root",
	"security",
	"staff",
	"status",
	"support",
	"system",
	"user",
	"web"
];

const trimOrigin = (value: string) => value.replace(/\/+$/, "");

export const createIdConfig = (overrides: Partial<IdConfig> = {}): IdConfig => {
	const secureCookies = overrides.secureCookies ?? true;
	const sessionCookieName = overrides.sessionCookieName ?? (secureCookies ? "__Host-flow_id" : "flow_id");
	const csrfCookieName = overrides.csrfCookieName ?? (secureCookies ? "__Host-flow_csrf" : "flow_csrf");
	const oauthPendingCookieName = overrides.oauthPendingCookieName ?? (secureCookies ? "__Host-flow_id_oauth" : "flow_id_oauth");
	const oauthStateCookieName = overrides.oauthStateCookieName ?? (secureCookies ? "__Host-flow_id_oauth_state" : "flow_id_oauth_state");

	const databasePath = overrides.databasePath ?? path.resolve(import.meta.dirname, "../..", sharedConfiguration.storageDirectory, "flow-id.sqlite");

	return {
		databasePath,
		// Empty path keeps the signing key in memory only (in-memory databases in tests).
		oidcSigningKeyPath: overrides.oidcSigningKeyPath ?? (databasePath === ":memory:" ? "" : path.join(path.dirname(databasePath), "oidc-signing-key.pem")),
		webOrigin: trimOrigin(overrides.webOrigin ?? sharedConfiguration.identity.webOrigin),
		issuer: trimOrigin(overrides.issuer ?? sharedConfiguration.identity.issuer),
		matrixServerName: (overrides.matrixServerName ?? sharedConfiguration.serverName).trim().toLowerCase(),
		secureCookies,
		sessionCookieName,
		csrfCookieName,
		oauthPendingCookieName,
		oauthStateCookieName,
		sessionTtlMs: overrides.sessionTtlMs ?? 30 * 24 * 60 * 60_000,
		emailTokenTtlMs: overrides.emailTokenTtlMs ?? 24 * 60 * 60_000,
		passwordResetTtlMs: overrides.passwordResetTtlMs ?? 30 * 60_000,
		handleTokenTtlMs: overrides.handleTokenTtlMs ?? 24 * 60 * 60_000,
		oauthStateTtlMs: overrides.oauthStateTtlMs ?? 10 * 60_000,
		oauthPendingTtlMs: overrides.oauthPendingTtlMs ?? 20 * 60_000,
		oidcCodeTtlMs: overrides.oidcCodeTtlMs ?? 5 * 60_000,
		oidcTokenTtlMs: overrides.oidcTokenTtlMs ?? 60 * 60_000,
		oidcConsentTtlMs: overrides.oidcConsentTtlMs ?? 10 * 60_000,
		passwordMinLength: overrides.passwordMinLength ?? 12,
		passwordMaxLength: overrides.passwordMaxLength ?? 128,
		reservedHandles: overrides.reservedHandles ?? new Set(defaultReservedHandles),
		oauthProviders: overrides.oauthProviders ?? {}
	};
};
