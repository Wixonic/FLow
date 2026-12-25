import { Event, type EventRow } from "../components/event.ts";
import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { Identifiers } from "../lib/identifiers.ts";
import { Signing } from "../lib/signing.ts";

interface EventWithRoomVersionRow extends EventRow {
	room_version: string;
};

interface ScriptOptions {
	dryRun: boolean;
	resetOutbox: boolean;
};

const parseArguments = (): ScriptOptions => {
	const argumentsList = process.argv.slice(2);
	const options: ScriptOptions = {
		dryRun: false,
		resetOutbox: false
	};

	for (const argument of argumentsList) {
		switch (argument) {
			case "--dry-run":
				options.dryRun = true;
				break;

			case "--reset-outbox":
				options.resetOutbox = true;
				break;

			default:
				throw new Error(`Unknown option "${argument}". Usage: resign-local-events [--dry-run] [--reset-outbox]`);
		}
	}

	return options;
};

const main = async (): Promise<void> => {
	const options = parseArguments();
	const key = Signing.currentKey();
	const rows = database.connection.prepare(`
		SELECT e.event_identifier, e.room_identifier, e.sender, e.type, e.state_key, e.origin, e.origin_server_ts,
			e.content, e.prev_events, e.auth_events, e.depth, e.stream_ordering, e.redacts,
			e.unsigned, e.hashes, e.signatures, r.room_version
		FROM events e
		JOIN rooms r ON r.room_identifier = e.room_identifier
		ORDER BY e.stream_ordering ASC
	`).all() as unknown as EventWithRoomVersionRow[];

	let scanned = 0;
	let alreadyValid = 0;
	let resigned = 0;
	let skipped = 0;
	let outboxReset = 0;

	const updateEventStatement = database.connection.prepare("UPDATE events SET signatures = ? WHERE event_identifier = ?");
	const resetOutboxStatement = database.connection.prepare(`
		UPDATE federation_outbox
		SET attempts = 0, next_attempt_at = ?, last_error = NULL
		WHERE event_identifier = ? AND sent_at IS NULL
	`);
	const now = Date.now();

	const apply = (): void => {
		for (const row of rows) {
			scanned++;

			const parsedSender = Identifiers.parseUserIdentifier(row.sender);
			const isLocalSender = parsedSender !== undefined && Identifiers.isLocalServer(parsedSender.serverName);
			const event = Event.fromRow(row);
			const hasLocalSignature = configuration.server.name in event.signatures;

			if (!isLocalSender && !hasLocalSignature) {
				skipped++;
				continue;
			}

			const federationEvent = event.toFederationEvent();

			if (Event.computeReferenceHash(federationEvent, row.room_version) !== row.event_identifier) {
				console.warn(`Skipping "${row.event_identifier}" in "${row.room_identifier}": reference hash mismatch.`);
				skipped++;
				continue;
			}

			if (Event.verifySignature(configuration.server.name, key.key_identifier, key.public_key, federationEvent, row.room_version)) {
				alreadyValid++;
				continue;
			}

			const updatedSignatures = Event.sign(federationEvent, configuration.server.name, row.room_version);

			if (!Event.verifySignature(configuration.server.name, key.key_identifier, key.public_key, {
				...federationEvent,
				signatures: updatedSignatures
			}, row.room_version)) {
				throw new Error(`Could not verify re-signed event "${row.event_identifier}".`);
			}

			if (!options.dryRun) {
				updateEventStatement.run(JSON.stringify(updatedSignatures), row.event_identifier);

				if (options.resetOutbox) {
					const result = resetOutboxStatement.run(now, row.event_identifier);

					outboxReset += Number(result.changes);
				}
			}

			resigned++;
		}
	};

	if (options.dryRun) apply();
	else database.transaction(apply);

	console.log(`${options.dryRun ? "[dry-run] " : ""}Scanned ${scanned} event(s): ${resigned} re-signed, ${alreadyValid} already valid, ${skipped} skipped${options.resetOutbox ? `, ${outboxReset} outbox row(s) reset` : ""}.`);
};

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
} finally {
	database.close();
};
