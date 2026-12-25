export class HttpBodyLimitError extends Error {
	constructor(maximumBytes: number) {
		super(`Body exceeds the ${maximumBytes}-byte limit.`);
		this.name = "HttpBodyLimitError";
	}
}

export class HttpBody {
	static async read(message: Request | Response, maximumBytes: number): Promise<Buffer> {
		const declaredLength = Number(message.headers.get("content-length"));
		if (Number.isFinite(declaredLength) && declaredLength > maximumBytes) {
			await message.body?.cancel();
			throw new HttpBodyLimitError(maximumBytes);
		}
		if (!message.body) return Buffer.alloc(0);

		const reader = message.body.getReader();
		const chunks: Buffer[] = [];
		let length = 0;

		try {
			while (true) {
				const result = await reader.read();
				if (result.done) break;
				length += result.value.byteLength;
				if (length > maximumBytes) {
					await reader.cancel();
					throw new HttpBodyLimitError(maximumBytes);
				}
				chunks.push(Buffer.from(result.value));
			}
		} finally {
			reader.releaseLock();
		}

		return Buffer.concat(chunks, length);
	}

	static async readText(message: Request | Response, maximumBytes: number): Promise<string> {
		return new TextDecoder().decode(await HttpBody.read(message, maximumBytes));
	}
}
