import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";

import { configuration } from "../config.ts";

const deriveKey = (
	password: string,
	salt: Buffer,
	N: number,
	r: number,
	p: number,
	keyLength: number
): Promise<Buffer> => new Promise((resolve, reject) => {
	scrypt(password, salt, keyLength, {
		N,
		r,
		p,
		maxmem: configuration.authentication.password.scrypt.maxmem
	}, (error, derivedKey) => {
		if (error) reject(error);
		else resolve(derivedKey);
	});
});

export async function hashPassword(password: string): Promise<string> {
	const parameters = configuration.authentication.password;
	const salt = randomBytes(parameters.saltBytes);

	const key = await deriveKey(
		password,
		salt,
		parameters.scrypt.N,
		parameters.scrypt.r,
		parameters.scrypt.p,
		parameters.keyLength
	);

	return [
		"scrypt",
		parameters.scrypt.N,
		parameters.scrypt.r,
		parameters.scrypt.p,
		salt.toString("base64url"),
		key.toString("base64url")
	].join("$");
};

export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
	const parts = storedHash.split("$");

	if (parts.length !== 6 || parts[0] !== "scrypt") return false;

	const N = Number(parts[1]);
	const r = Number(parts[2]);
	const p = Number(parts[3]);
	const saltText = parts[4];
	const hashText = parts[5];

	if (saltText === undefined || hashText === undefined) return false;
	if (!Number.isSafeInteger(N) || N < 1024 || N > 262144) return false;
	if (!Number.isSafeInteger(r) || r < 1 || r > 16) return false;
	if (!Number.isSafeInteger(p) || p < 1 || p > 8) return false;

	const salt = Buffer.from(saltText, "base64url");
	const expected = Buffer.from(hashText, "base64url");

	if (salt.length === 0 || expected.length === 0 || expected.length > 128) return false;

	const actual = await deriveKey(password, salt, N, r, p, expected.length);

	return actual.length === expected.length && timingSafeEqual(actual, expected);
};

let dummyHashPromise: Promise<string> | undefined;

/**
 * Returns a hash used to spend the same amount of work when the account does
 * not exist, so a login failure does not reveal whether a localpart is taken.
 */
export function getDummyPasswordHash(): Promise<string> {
	dummyHashPromise ??= hashPassword(randomBytes(16).toString("hex"));

	return dummyHashPromise;
};