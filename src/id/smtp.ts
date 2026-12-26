import { randomUUID } from "node:crypto";
import net from "node:net";
import tls from "node:tls";

import { identityConfiguration } from "./config.ts";
import type { EmailMessage, Mailer } from "./mail.ts";

export interface SmtpConfig {
	readonly host: string;
	readonly port: number;
	readonly secure: boolean;
	readonly requireTls?: boolean;
	readonly user?: string;
	readonly pass?: string;
	readonly replyTo?: string;
	readonly from: string;
	readonly helo?: string;
	readonly timeoutMs?: number;
	readonly rejectUnauthorized?: boolean;
}

interface SmtpReply {
	readonly code: number;
	readonly lines: string[];
	readonly text: string;
}

class LineReader {
	private readonly socket: net.Socket | tls.TLSSocket;
	private buffer = "";
	private readonly lines: string[] = [];
	private readonly waiters: Array<(line: string | null) => void> = [];
	private ended = false;
	private readonly onData: (chunk: Buffer) => void;
	private readonly onEnd: () => void;

	constructor(socket: net.Socket | tls.TLSSocket) {
		this.socket = socket;
		this.onData = (chunk) => this.push(chunk);
		this.onEnd = () => this.end();
		socket.on("data", this.onData);
		socket.on("close", this.onEnd);
		socket.on("end", this.onEnd);
		socket.on("error", this.onEnd);
	}

	private push(chunk: Buffer): void {
		this.buffer += chunk.toString("utf8");
		let index = this.buffer.indexOf("\n");
		while (index >= 0) {
			let line = this.buffer.slice(0, index);
			if (line.endsWith("\r")) line = line.slice(0, -1);
			this.buffer = this.buffer.slice(index + 1);
			const waiter = this.waiters.shift();
			if (waiter) waiter(line);
			else this.lines.push(line);
			index = this.buffer.indexOf("\n");
		}
	}

	private end(): void {
		if (this.ended) return;
		this.ended = true;
		while (this.waiters.length > 0) this.waiters.shift()?.(null);
	}

	detach(): void {
		this.socket.off("data", this.onData);
	}

	readLine(): Promise<string | null> {
		const queued = this.lines.shift();
		if (queued !== undefined) return Promise.resolve(queued);
		if (this.ended) return Promise.resolve(null);
		return new Promise((resolve) => this.waiters.push(resolve));
	}
}

const sanitizeHeader = (value: string): string => value.replace(/[\r\n]+/g, " ").trim();

const encodeHeaderWord = (value: string): string => {
	const clean = sanitizeHeader(value);
	return /^[\x20-\x7e]*$/.test(clean) ? clean : `=?UTF-8?B?${Buffer.from(clean, "utf8").toString("base64")}?=`;
};

const wrapBase64 = (value: string): string => {
	const encoded = Buffer.from(value, "utf8").toString("base64");
	const lines: string[] = [];
	for (let index = 0; index < encoded.length; index += 76) lines.push(encoded.slice(index, index + 76));
	return lines.join("\r\n");
};

const extractAddress = (value: string): string => {
	const cleaned = sanitizeHeader(value);
	const angle = /<([^<>]+)>/.exec(cleaned);
	const address = (angle?.[1] ?? cleaned).trim();
	if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(address)) throw new Error("Invalid SMTP address.");
	return address;
};

const buildMessage = (config: SmtpConfig, message: EmailMessage): string => {
	const from = sanitizeHeader(config.from);
	const to = sanitizeHeader(message.to);
	const subject = encodeHeaderWord(message.subject);
	const domain = (() => {
		try {
			return extractAddress(config.from).split("@")[1] ?? "flow.wixonic.fr";
		} catch {
			return "flow.wixonic.fr";
		}
	})();
	const headers = [
		`From: ${from}`,
		`To: ${to}`,
		...(config.replyTo?.trim() ? [`Reply-To: ${sanitizeHeader(config.replyTo)}`] : []),
		`Subject: ${subject}`,
		`Date: ${new Date().toUTCString()}`,
		`Message-ID: <${randomUUID()}@${domain}>`,
		"MIME-Version: 1.0"
	];

	if (!message.html) {
		headers.push("Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64");
		return `${headers.join("\r\n")}\r\n\r\n${wrapBase64(message.text)}\r\n`;
	}

	const boundary = `flow_${randomUUID().replaceAll("-", "")}`;
	headers.push(`Content-Type: multipart/alternative; boundary="${boundary}"`);
	const body = [
		`--${boundary}`,
		"Content-Type: text/plain; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		wrapBase64(message.text),
		`--${boundary}`,
		"Content-Type: text/html; charset=utf-8",
		"Content-Transfer-Encoding: base64",
		"",
		wrapBase64(message.html),
		`--${boundary}--`,
		""
	].join("\r\n");
	return `${headers.join("\r\n")}\r\n\r\n${body}`;
};

const dotStuff = (data: string): string => data.replace(/(^|\r\n)\./g, "$1..");

export class SmtpMailer implements Mailer {
	private readonly config: SmtpConfig;

	constructor(config: SmtpConfig) {
		if (!config.host.trim()) throw new Error("SMTP host must not be empty.");
		if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error("SMTP port must be valid.");
		if (config.timeoutMs !== undefined && (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1)) throw new Error("SMTP timeout must be positive.");
		const user = config.user?.trim() ? config.user : undefined;
		const pass = config.pass ? config.pass : undefined;
		if (Boolean(user) !== Boolean(pass)) throw new Error("SMTP credentials must include both user and password.");
		if (config.replyTo?.trim()) extractAddress(config.replyTo);
		this.config = { ...config, user, pass };
	}

	private async sendMessage(message: EmailMessage): Promise<void> {
		const timeoutMs = this.config.timeoutMs ?? identityConfiguration.smtp.timeoutMs;
		const host = this.config.host;
		const port = this.config.port;
		const helo = this.config.helo ?? identityConfiguration.smtp.helo;

		let socket!: net.Socket | tls.TLSSocket;
		let reader!: LineReader;

		const attach = (next: net.Socket | tls.TLSSocket) => {
			socket = next;
			reader = new LineReader(next);
			next.setTimeout(timeoutMs, () => next.destroy(new Error("SMTP connection timed out.")));
			next.on("error", () => undefined);
		};

		const waitForConnection = <T extends net.Socket>(connection: T, readyEvent: "connect" | "secureConnect"): Promise<T> => new Promise((resolve, reject) => {
			const cleanup = () => {
				clearTimeout(timeout);
				connection.off("error", onError);
				connection.off("close", onClose);
				connection.off(readyEvent, onReady);
			};
			const onError = (error: Error) => { cleanup(); reject(error); };
			const onClose = () => { cleanup(); reject(new Error("SMTP connection closed unexpectedly.")); };
			const onReady = () => { cleanup(); resolve(connection); };
			const timeout = setTimeout(() => connection.destroy(new Error("SMTP connection timed out.")), timeoutMs);
			timeout.unref();
			connection.once("error", onError);
			connection.once("close", onClose);
			connection.once(readyEvent, onReady);
		});

		const connect = (): Promise<net.Socket | tls.TLSSocket> => this.config.secure
			? waitForConnection(tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: this.config.rejectUnauthorized ?? true }), "secureConnect")
			: waitForConnection(net.connect({ host, port }), "connect");

		const write = (data: string): Promise<void> => new Promise((resolve, reject) => {
			socket.write(data, "utf8", (error) => (error ? reject(error) : resolve()));
		});

		const readReply = async (): Promise<SmtpReply> => {
			const lines: string[] = [];
			for (;;) {
				const line = await reader.readLine();
				if (line === null) throw new Error("SMTP connection closed unexpectedly.");
				lines.push(line);
				if (line.length >= 4 && line[3] === "-") continue;
				break;
			}
			const first = lines[0] ?? "";
			const code = Number.parseInt(first.slice(0, 3), 10);
			if (!Number.isInteger(code)) throw new Error(`Invalid SMTP reply: ${first}`);
			return { code, lines, text: lines.join("\n") };
		};

		const expect = async (expected: number | number[], command: string): Promise<SmtpReply> => {
			const reply = await readReply();
			const allowed = Array.isArray(expected) ? expected : [expected];
			if (!allowed.includes(reply.code)) throw new Error(`SMTP ${command} failed (${reply.code}): ${reply.text}`);
			return reply;
		};

		const command = async (line: string, expected: number | number[], label = line): Promise<SmtpReply> => {
			await write(`${line}\r\n`);
			return expect(expected, label);
		};

		attach(await connect());
		try {
			await expect(220, "greeting");

			let ehlo = await command(`EHLO ${helo}`, 250, "EHLO");
			let capabilities = ehlo.lines.slice(1).map((line) => line.slice(4).toUpperCase());
			let encrypted = this.config.secure;

			if (!this.config.secure && capabilities.includes("STARTTLS")) {
				await command("STARTTLS", 220, "STARTTLS");
				const plainSocket = socket;
				reader.detach();
				plainSocket.setTimeout(0);
				plainSocket.removeAllListeners("timeout");

				const secureSocket = await waitForConnection(tls.connect({
					socket: plainSocket,
					servername: net.isIP(host) ? undefined : host,
					rejectUnauthorized: this.config.rejectUnauthorized ?? true
				}), "secureConnect");
				attach(secureSocket);
				encrypted = true;
				ehlo = await command(`EHLO ${helo}`, 250, "EHLO");
				capabilities = ehlo.lines.slice(1).map((line) => line.slice(4).toUpperCase());
			}

			if (!encrypted && this.config.requireTls !== false) throw new Error("SMTP requires TLS or STARTTLS.");

			if (this.config.user !== undefined && this.config.pass !== undefined) {
				const authLine = capabilities.find((line) => line.startsWith("AUTH")) ?? "";
				const methods = authLine.split(/\s+/).slice(1);
				if (methods.includes("PLAIN") || !methods.includes("LOGIN")) {
					const token = Buffer.from(`\0${this.config.user}\0${this.config.pass}`, "utf8").toString("base64");
					await command(`AUTH PLAIN ${token}`, 235, "AUTH PLAIN");
				} else {
					await command("AUTH LOGIN", 334, "AUTH LOGIN");
					await command(Buffer.from(this.config.user, "utf8").toString("base64"), 334, "AUTH LOGIN user");
					await command(Buffer.from(this.config.pass, "utf8").toString("base64"), 235, "AUTH LOGIN password");
				}
			}

			const envelopeFrom = extractAddress(this.config.from);
			const envelopeTo = extractAddress(message.to);
			await command(`MAIL FROM:<${envelopeFrom}>`, 250, "MAIL FROM");
			await command(`RCPT TO:<${envelopeTo}>`, [250, 251], "RCPT TO");
			await command("DATA", 354, "DATA");
			const payload = dotStuff(buildMessage(this.config, message));
			await write(`${payload}\r\n.\r\n`);
			await expect(250, "message body");
			try {
				await command("QUIT", 221, "QUIT");
			} catch {
				// The server accepted the message; a failed QUIT is not a delivery failure.
			}
		} finally {
			socket.destroy();
		}
	}

	async send(message: EmailMessage): Promise<void> {
		await this.sendMessage(message);
	}
}

