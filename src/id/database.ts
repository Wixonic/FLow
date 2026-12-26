import { SqliteDatabase } from "../shared/database.ts";

const schemaV1 = `
CREATE TABLE handles (
	handle TEXT PRIMARY KEY,
	account_id TEXT NOT NULL UNIQUE,
	state TEXT NOT NULL CHECK (state IN ('reserved', 'active', 'tombstone')),
	created_at INTEGER NOT NULL,
	tombstoned_at INTEGER
);

CREATE TABLE accounts (
	id TEXT PRIMARY KEY,
	email TEXT NOT NULL UNIQUE,
	email_verified_at INTEGER,
	email_source TEXT,
	password_hash TEXT,
	display_name TEXT NOT NULL,
	bio TEXT NOT NULL DEFAULT '',
	public_enabled INTEGER NOT NULL DEFAULT 0 CHECK (public_enabled IN (0, 1)),
	status TEXT NOT NULL CHECK (status IN ('pending', 'active', 'closed')),
	created_at INTEGER NOT NULL,
	closed_at INTEGER
);

CREATE TABLE sessions (
	id TEXT PRIMARY KEY,
	account_id TEXT NOT NULL REFERENCES accounts(id),
	token_hash TEXT NOT NULL UNIQUE,
	csrf_hash TEXT NOT NULL,
	auth_method TEXT NOT NULL,
	user_agent TEXT NOT NULL DEFAULT '',
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	revoked_at INTEGER
);
CREATE INDEX sessions_account ON sessions(account_id);

CREATE TABLE email_tokens (
	token_hash TEXT PRIMARY KEY,
	account_id TEXT NOT NULL REFERENCES accounts(id),
	purpose TEXT NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER,
	created_at INTEGER NOT NULL
);

CREATE TABLE external_identities (
	provider TEXT NOT NULL,
	subject TEXT NOT NULL,
	account_id TEXT NOT NULL REFERENCES accounts(id),
	username TEXT,
	created_at INTEGER NOT NULL,
	PRIMARY KEY (provider, subject),
	UNIQUE (account_id, provider)
);

CREATE TABLE matrix_accounts (
	homeserver TEXT NOT NULL,
	user_id TEXT NOT NULL,
	account_id TEXT NOT NULL REFERENCES accounts(id),
	linked_at INTEGER NOT NULL,
	PRIMARY KEY (homeserver, user_id)
);

CREATE TABLE outbox (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	kind TEXT NOT NULL,
	to_email TEXT NOT NULL,
	subject TEXT NOT NULL,
	text_body TEXT NOT NULL,
	html_body TEXT,
	created_at INTEGER NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	sent_at INTEGER,
	last_error TEXT
);
CREATE INDEX outbox_pending ON outbox(sent_at, id);
`;

const schemaV2 = `
ALTER TABLE accounts ADD COLUMN pending_email TEXT;

ALTER TABLE outbox ADD COLUMN dedup_key TEXT;
ALTER TABLE outbox ADD COLUMN next_attempt_at INTEGER NOT NULL DEFAULT 0;
CREATE UNIQUE INDEX outbox_dedup ON outbox(dedup_key) WHERE dedup_key IS NOT NULL;
CREATE INDEX outbox_due ON outbox(sent_at, next_attempt_at, id);

CREATE TABLE oauth_states (
	state_hash TEXT PRIMARY KEY,
	provider TEXT NOT NULL,
	redirect_uri TEXT NOT NULL,
	return_to TEXT,
	linking_account_id TEXT REFERENCES accounts(id),
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);

CREATE TABLE oauth_pending_registrations (
	token_hash TEXT PRIMARY KEY,
	provider TEXT NOT NULL,
	subject TEXT NOT NULL,
	username TEXT,
	email TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);

CREATE TABLE oidc_clients (
	client_id TEXT PRIMARY KEY,
	client_name TEXT,
	redirect_uris TEXT NOT NULL,
	client_secret_hash TEXT,
	trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1)),
	created_at INTEGER NOT NULL
);

CREATE TABLE oidc_consent_grants (
	account_id TEXT NOT NULL REFERENCES accounts(id),
	client_id TEXT NOT NULL REFERENCES oidc_clients(client_id),
	created_at INTEGER NOT NULL,
	PRIMARY KEY (account_id, client_id)
);

CREATE TABLE oidc_authorization_requests (
	request_id TEXT PRIMARY KEY,
	client_id TEXT NOT NULL REFERENCES oidc_clients(client_id),
	account_id TEXT NOT NULL REFERENCES accounts(id),
	redirect_uri TEXT NOT NULL,
	scope TEXT NOT NULL,
	state TEXT,
	nonce TEXT,
	code_challenge TEXT NOT NULL,
	auth_time INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL
);

CREATE TABLE oidc_codes (
	code_hash TEXT PRIMARY KEY,
	client_id TEXT NOT NULL REFERENCES oidc_clients(client_id),
	account_id TEXT NOT NULL REFERENCES accounts(id),
	redirect_uri TEXT NOT NULL,
	scope TEXT NOT NULL,
	nonce TEXT,
	code_challenge TEXT NOT NULL,
	auth_time INTEGER NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	used_at INTEGER
);

CREATE TABLE oidc_tokens (
	token_hash TEXT PRIMARY KEY,
	client_id TEXT NOT NULL REFERENCES oidc_clients(client_id),
	account_id TEXT NOT NULL REFERENCES accounts(id),
	scope TEXT NOT NULL,
	nonce TEXT,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	revoked_at INTEGER
);

CREATE TABLE oidc_keys (
	kid TEXT PRIMARY KEY,
	private_key TEXT NOT NULL,
	public_key TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
`;

const schemaV3 = `
CREATE TABLE matrix_provisioning_outbox (
	localpart TEXT PRIMARY KEY,
	display_name TEXT NOT NULL,
	attempts INTEGER NOT NULL DEFAULT 0,
	next_attempt_at INTEGER NOT NULL DEFAULT 0,
	last_error TEXT,
	created_at INTEGER NOT NULL
);
CREATE INDEX matrix_provisioning_due ON matrix_provisioning_outbox(next_attempt_at, created_at);
INSERT INTO matrix_provisioning_outbox (localpart, display_name, created_at)
SELECT handles.handle, accounts.display_name, accounts.created_at
FROM handles JOIN accounts ON accounts.id = handles.account_id
WHERE handles.state = 'active' AND accounts.status = 'active';
`;

const schemaV4 = `
ALTER TABLE matrix_accounts ADD COLUMN provisioned_at INTEGER;
UPDATE matrix_accounts SET provisioned_at = linked_at;
`;

// The OIDC private key moves to a 0600 file next to the database; the column stays only so pre-upgrade rows can be exported to that file and then scrubbed to NULL.
const schemaV5 = `
CREATE TABLE oidc_keys_migrated (
	kid TEXT PRIMARY KEY,
	private_key TEXT,
	public_key TEXT NOT NULL,
	created_at INTEGER NOT NULL
);
INSERT INTO oidc_keys_migrated (kid, private_key, public_key, created_at)
SELECT kid, private_key, public_key, created_at FROM oidc_keys;
DROP TABLE oidc_keys;
ALTER TABLE oidc_keys_migrated RENAME TO oidc_keys;
`;

// Manual OpenID links created before provisioned_at was stamped on linking stay NULL; a local link with no provisioning outbox row is established, not pending, so backfill it (pending auto-provisioning rows always carry an outbox entry).
const schemaV6 = `
UPDATE matrix_accounts SET provisioned_at = linked_at
WHERE provisioned_at IS NULL
AND EXISTS (
	SELECT 1 FROM handles
	WHERE handles.account_id = matrix_accounts.account_id
	AND handles.state = 'active'
	AND handles.handle = substr(matrix_accounts.user_id, 2, instr(matrix_accounts.user_id, ':') - 2)
	AND NOT EXISTS (SELECT 1 FROM matrix_provisioning_outbox WHERE localpart = handles.handle)
);
`;

const migrations = [
	{ version: 1, name: "base", sql: schemaV1 },
	{ version: 2, name: "identity-extensions", sql: schemaV2 },
	{ version: 3, name: "matrix-provisioning-outbox", sql: schemaV3 },
	{ version: 4, name: "matrix-provisioned-at", sql: schemaV4 },
	{ version: 5, name: "oidc-key-out-of-db", sql: schemaV5 },
	{ version: 6, name: "matrix-manual-link-provisioned-at", sql: schemaV6 }
];

export class IdDatabase extends SqliteDatabase {
	constructor(filePath: string) {
		super(filePath);
		try {
			this.migrate();
		} catch (error) {
			this.close();
			throw error;
		}
	}

	private migrate(): void {
		this.connection.exec("CREATE TABLE IF NOT EXISTS id_migrations (version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL);");
		const current = this.connection.prepare("SELECT COALESCE(MAX(version), 0) AS version FROM id_migrations").get() as { version: number };

		for (const migration of migrations) {
			if (migration.version <= current.version) continue;
			this.transaction(() => {
				this.connection.exec(migration.sql);
				this.connection.prepare("INSERT INTO id_migrations (version, name, applied_at) VALUES (?, ?, ?)").run(migration.version, migration.name, Date.now());
			});
		}
	}
}
