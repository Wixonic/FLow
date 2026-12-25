import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

export const randomToken = (bytes = 32): string => randomBytes(bytes).toString("base64url");

export const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

export const safeEqual = (left: string, right: string): boolean => {
	const a = Buffer.from(left);
	const b = Buffer.from(right);
	return a.length === b.length && timingSafeEqual(a, b);
};

const SCRYPT_N = 32768;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEY_LENGTH = 32;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

const derive = (password: string, salt: Buffer, keyLength: number): Promise<Buffer> => new Promise((resolve, reject) => {
	scrypt(password, salt, keyLength, {
		N: SCRYPT_N,
		r: SCRYPT_R,
		p: SCRYPT_P,
		maxmem: SCRYPT_MAXMEM
	}, (error, key) => {
		if (error) reject(error);
		else resolve(key);
	});
});

export const hashPassword = async (password: string): Promise<string> => {
	const salt = randomBytes(16);
	const key = await derive(password, salt, SCRYPT_KEY_LENGTH);
	return ["scrypt", String(SCRYPT_N), String(SCRYPT_R), String(SCRYPT_P), salt.toString("base64url"), key.toString("base64url")].join("$");
};

export const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;

	const N = Number(parts[1]);
	const r = Number(parts[2]);
	const p = Number(parts[3]);
	const saltText = parts[4];
	const keyText = parts[5];
	if (!saltText || !keyText) return false;
	if (!Number.isSafeInteger(N) || N < 1024 || N > 262144) return false;
	if (!Number.isSafeInteger(r) || r < 1 || r > 16) return false;
	if (!Number.isSafeInteger(p) || p < 1 || p > 8) return false;

	const salt = Buffer.from(saltText, "base64url");
	const expected = Buffer.from(keyText, "base64url");
	if (salt.length === 0 || expected.length === 0 || expected.length > 128) return false;

	const actual = await derive(password, salt, expected.length);
	return actual.length === expected.length && timingSafeEqual(actual, expected);
};
