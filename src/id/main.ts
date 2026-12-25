import { configuration } from "../config.ts";
import { logger } from "../shared/logger.ts";
import { Secrets, type FlowSecrets } from "../shared/secrets.ts";

import { AccountService } from "./accounts.ts";
import { createIdConfig, identityConfiguration, type OAuthProviderName, type OAuthProviderSettings } from "./config.ts";
import { IdDatabase } from "./database.ts";
import { createIdApp, type IdApp } from "./http.ts";
import { MatrixLinker } from "./matrix.ts";
import { OAuthService } from "./oauth.ts";
import { OidcProvider } from "./oidc.ts";
import { HttpMatrixProvisioner } from "./provisioner.ts";
import { SmtpMailer } from "./smtp.ts";

export class IdentityService {
	private app: IdApp | undefined;
	private database: IdDatabase | undefined;
	private accounts: AccountService | undefined;
	private timer: NodeJS.Timeout | undefined;
	private task: Promise<void> | undefined;

	start(): void {
		if (this.timer) return;
		this.getApp();
		this.schedulePending();
		this.timer = setInterval(() => this.schedulePending(), identityConfiguration.worker.intervalMilliseconds);
		this.timer.unref();
	}

	async stop(): Promise<void> {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		await this.task;
	}

	close(): void {
		this.database?.close();
		this.database = undefined;
		this.accounts = undefined;
		this.app = undefined;
	}

	getApp(): IdApp {
		if (this.app) return this.app;

		const secrets = Secrets.read();
		const config = createIdConfig({
			secureCookies: !configuration.development,
			oauthProviders: this.oauthProviders(secrets)
		});
		const internalSecret = secrets.internal?.secret;
		const internalPort = secrets.internal?.port ?? configuration.internal.port;
		const provisioner = internalSecret ? new HttpMatrixProvisioner({ baseUrl: `http://${configuration.internal.host}:${internalPort}`, secret: internalSecret, timeoutMs: identityConfiguration.worker.provisioningTimeoutMilliseconds }) : undefined;
		const smtp = identityConfiguration.smtp;
		const mailer = smtp.host ? new SmtpMailer({ ...smtp, user: secrets.id?.smtp?.user, pass: secrets.id?.smtp?.password }) : undefined;

		if (!provisioner) logger.warn("[ID] Matrix provisioning is pending: internal.secret is not configured.");
		if (!mailer) logger.warn("[ID] Email delivery is pending: SMTP is not configured.");

		const database = new IdDatabase(config.databasePath);
		try {
			const accounts = new AccountService(database, config, { mailer, provisioner });
			const oauth = new OAuthService(accounts, config);
			const oidc = new OidcProvider(accounts, config);
			const matrixLinker = new MatrixLinker(accounts, config, { allowInsecure: configuration.development });
			this.app = createIdApp(accounts, config, { oauth, oidc, matrixLinker });
			this.database = database;
			this.accounts = accounts;
			return this.app;
		} catch (error) {
			database.close();
			throw error;
		}
	}

	private oauthProviders(secrets: FlowSecrets): Partial<Record<OAuthProviderName, OAuthProviderSettings>> {
		const providers: Partial<Record<OAuthProviderName, OAuthProviderSettings>> = {};
		for (const name of ["discord", "github"] as const) {
			const provider = secrets.id?.oauth?.[name];
			if (!provider?.clientId && !provider?.clientSecret) continue;
			if (!provider.clientId || !provider.clientSecret) throw new Error(`FLow ID ${name} OAuth credentials must include a client ID and secret.`);
			providers[name] = { clientId: provider.clientId, clientSecret: provider.clientSecret };
		}
		return providers;
	}

	private schedulePending(): void {
		if (!this.accounts || this.task) return;
		const task = this.accounts.processPending();
		this.task = task;
		void task.finally(() => {
			if (this.task === task) this.task = undefined;
		}).catch((error) => logger.error("[ID] Pending work failed:", error));
	}
}
