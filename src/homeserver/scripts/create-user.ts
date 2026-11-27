import { User, type UserKind } from "../components/user.ts";
import { database } from "../lib/database.ts";
import { hashPassword } from "../lib/password.ts";

interface ScriptOptions {
	localpart?: string;
	password?: string;
	displayName?: string;
	kind: UserKind;
};

const parseArguments = (): ScriptOptions => {
	const argumentsList = process.argv.slice(2);
	const options: ScriptOptions = {
		kind: "human"
	};

	for (let index = 0; index < argumentsList.length; index++) {
		const argument = argumentsList[index];

		if (argument === undefined) continue;

		switch (argument) {
			case "--password":
				options.password = argumentsList[++index];
				break;

			case "--display-name":
				options.displayName = argumentsList[++index];
				break;

			case "--kind": {
				const kind = argumentsList[++index];

				if (kind !== "human" && kind !== "bot") throw new Error("The kind must be \"human\" or \"bot\".");

				options.kind = kind;
				break;
			}

			default:
				if (argument.startsWith("--")) throw new Error(`Unknown option "${argument}".`);
				if (options.localpart !== undefined) throw new Error("Only one localpart may be provided.");

				options.localpart = argument;
		}
	}

	return options;
};

const main = async (): Promise<void> => {
	const options = parseArguments();

	if (options.localpart === undefined) throw new Error("Usage: create-user <localpart> --password <password> [--display-name <name>] [--kind human|bot]");
	if (options.password === undefined) throw new Error("The --password option is required.");

	User.validateLocalpart(options.localpart);
	User.validatePassword(options.password);

	const user = User.create({
		localpart: options.localpart,
		kind: options.kind,
		passwordHash: await hashPassword(options.password),
		displayName: User.validateDisplayName(options.displayName ?? null)
	});

	console.log(`Created ${user.userIdentifier}.`);
};

try {
	await main();
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
} finally {
	database.close();
};