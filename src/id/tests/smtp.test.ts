import assert from "node:assert/strict";
import net from "node:net";
import { test } from "node:test";

import { IdDatabase } from "../database.ts";
import type { EmailMessage, Mailer } from "../mail.ts";
import { Outbox } from "../mail.ts";
import { SmtpMailer } from "../smtp.ts";

test("outbox deduplicates by key, backs off failed deliveries and retries later", async () => {
	const database = new IdDatabase(":memory:");
	let now = 1_000_000;
	const outbox = new Outbox(database, () => now);
	const message: EmailMessage = {
		kind: "verify_email",
		to: "wixonic@example.com",
		subject: "Confirm your email",
		text: "Confirm",
		html: "<p>Confirm</p>",
		dedupKey: "verification:account-1"
	};

	assert.equal(outbox.enqueue(message, now), true);
	assert.equal(outbox.enqueue(message, now), false);
	assert.equal(outbox.allPending().length, 1);

	let attempts = 0;
	const mailer: Mailer = {
		async send(): Promise<void> {
			attempts++;
			if (attempts === 1) throw new Error("SMTP unavailable");
		}
	};

	const first = await outbox.deliverPending(mailer, 20, now);
	assert.equal(first, 0);
	assert.equal(outbox.pending(20, now).length, 0);
	const pendingAfterFailure = outbox.allPending();
	assert.equal(pendingAfterFailure[0]?.attempts, 1);
	assert.ok((pendingAfterFailure[0]?.next_attempt_at ?? 0) > now);

	now += 29_000;
	assert.equal(outbox.pending(20, now).length, 0);
	now += 1_000;
	assert.equal(outbox.pending(20, now).length, 1);

	const second = await outbox.deliverPending(mailer, 20, now);
	assert.equal(second, 1);
	assert.equal(outbox.allPending().length, 0);
	assert.equal(outbox.enqueue(message, now), false);
	assert.equal(attempts, 2);
});

test("SMTP mailer sends an authenticated multipart message", async () => {
	const received: { commands: string[]; envelope: string[]; data: string } = { commands: [], envelope: [], data: "" };

	const server = net.createServer((socket) => {
		let buffer = "";
		let inData = false;
		let dataLines: string[] = [];

		socket.setEncoding("utf8");
		socket.write("220 smtp.test ESMTP\r\n");

		socket.on("data", (chunk: string) => {
			buffer += chunk;
			let index = buffer.indexOf("\r\n");
			while (index >= 0) {
				const line = buffer.slice(0, index);
				buffer = buffer.slice(index + 2);
				index = buffer.indexOf("\r\n");

				if (inData) {
					if (line === ".") {
						inData = false;
						received.data = dataLines.join("\r\n");
						socket.write("250 2.0.0 queued\r\n");
					} else {
						dataLines.push(line.startsWith("..") ? line.slice(1) : line);
					}
					continue;
				}

				received.commands.push(line);
				if (line.startsWith("EHLO ")) {
					socket.write("250-smtp.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n");
				} else if (line.startsWith("AUTH PLAIN ")) {
					socket.write("235 2.7.0 authenticated\r\n");
				} else if (line.startsWith("MAIL FROM:")) {
					received.envelope.push(line);
					socket.write("250 2.1.0 ok\r\n");
				} else if (line.startsWith("RCPT TO:")) {
					received.envelope.push(line);
					socket.write("250 2.1.5 ok\r\n");
				} else if (line === "DATA") {
					inData = true;
					socket.write("354 end with <CRLF>.<CRLF>\r\n");
				} else if (line === "QUIT") {
					socket.write("221 2.0.0 bye\r\n");
					socket.end();
				} else {
					socket.write("250 ok\r\n");
				}
			}
		});
	});

	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	assert.ok(address && typeof address === "object");

	try {
		const mailer = new SmtpMailer({
			host: "127.0.0.1",
			port: address.port,
			secure: false,
			requireTls: false,
			user: "smtp-user",
			pass: "smtp-pass",
			replyTo: "contact@wixonic.example",
			from: "FLow ID <no-reply@id.example>",
			helo: "id.example",
			timeoutMs: 5_000
		});
		await mailer.send({
			kind: "login_alert",
			to: "wixonic@example.com",
			subject: "New sign-in to your FLow ID",
			text: "Your FLow ID was just used to sign in.",
			html: "<p>Your FLow ID was just used to sign in.</p>"
		});

		assert.equal(received.commands[0], "EHLO id.example");
		const auth = received.commands.find((line) => line.startsWith("AUTH PLAIN "));
		assert.ok(auth);
		assert.equal(Buffer.from(auth.slice("AUTH PLAIN ".length), "base64").toString("utf8"), "\0smtp-user\0smtp-pass");
		assert.deepEqual(received.envelope, ["MAIL FROM:<no-reply@id.example>", "RCPT TO:<wixonic@example.com>"]);
		assert.match(received.data, /^From: FLow ID <no-reply@id\.example>\r\n/m);
		assert.match(received.data, /^To: wixonic@example\.com\r\n/m);
		assert.match(received.data, /^Reply-To: contact@wixonic\.example\r\n/m);
		assert.match(received.data, /^Subject: New sign-in to your FLow ID\r\n/m);
		assert.match(received.data, /Content-Type: multipart\/alternative; boundary=/);

		const htmlPart = /Content-Type: text\/html; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--/.exec(received.data);
		assert.ok(htmlPart?.[1]);
		assert.equal(Buffer.from(htmlPart[1].replace(/\r\n/g, ""), "base64").toString("utf8"), "<p>Your FLow ID was just used to sign in.</p>");

		const textPart = /Content-Type: text\/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n([\s\S]*?)\r\n--/.exec(received.data);
		assert.ok(textPart?.[1]);
		assert.equal(Buffer.from(textPart[1].replace(/\r\n/g, ""), "base64").toString("utf8"), "Your FLow ID was just used to sign in.");
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("SMTP refuses to send credentials or mail without TLS by default", async () => {
	const commands: string[] = [];
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		socket.write("220 smtp.test ESMTP\r\n");
		socket.on("data", (chunk: string) => {
			commands.push(chunk);
			if (chunk.startsWith("EHLO ")) socket.write("250-smtp.test\r\n250 AUTH PLAIN\r\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	assert.ok(address && typeof address === "object");

	try {
		const mailer = new SmtpMailer({ host: "127.0.0.1", port: address.port, secure: false, user: "user", pass: "password", from: "id@example.com" });
		await assert.rejects(mailer.send({ kind: "login_alert", to: "alice@example.com", subject: "Hello", text: "Hello" }), /requires TLS/);
		assert.equal(commands.length, 1);
		assert.match(commands[0] ?? "", /^EHLO /);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("SMTP TLS upgrades time out when the server never completes the handshake", { timeout: 5_000 }, async () => {
	const server = net.createServer((socket) => {
		socket.setEncoding("utf8");
		socket.write("220 smtp.test ESMTP\r\n");
		socket.on("data", (chunk: string) => {
			if (chunk.startsWith("EHLO ")) socket.write("250-smtp.test\r\n250 STARTTLS\r\n");
			else if (chunk.startsWith("STARTTLS")) socket.write("220 Ready to start TLS\r\n");
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	const address = server.address();
	assert.ok(address && typeof address === "object");

	try {
		const mailer = new SmtpMailer({ host: "127.0.0.1", port: address.port, secure: false, from: "id@example.com", timeoutMs: 50 });
		await assert.rejects(mailer.send({ kind: "login_alert", to: "alice@example.com", subject: "Hello", text: "Hello" }), /timed out/);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
