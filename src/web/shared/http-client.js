export class HttpRequestError extends Error {
	constructor(message, { status = 0, errcode = null } = {}) {
		super(message);
		this.name = "HttpRequestError";
		this.status = status;
		this.errcode = errcode;
	}
}

export class HttpClient {
	constructor(client) {
		this.client = client;
	}

	getAccessToken() {
		return this.client?.getAccessToken?.() ?? null;
	}

	getBaseUrl() {
		return this.client?.baseUrl ?? this.client?.getHomeserverUrl?.() ?? null;
	}

	async request(method, path, { body, headers = {}, require_auth = true, allow_non_json = false } = {}) {
		const token = this.getAccessToken();
		const base_url = this.getBaseUrl();
		if (!base_url || (require_auth && !token)) throw new HttpRequestError("Not signed in.");

		const request_headers = {
			...(token ? { authorization: `Bearer ${token}` } : {}),
			...(body !== undefined ? { "content-type": "application/json" } : {}),
			...headers
		};

		const response = await fetch(new URL(path, base_url), {
			method,
			headers: request_headers,
			...(body !== undefined ? { body: JSON.stringify(body) } : {})
		});

		let payload = null;
		if (response.status !== 204 && response.status !== 205) {
			try {
				payload = await response.json();
			} catch (error) {
				if (response.ok && !allow_non_json) throw error;
			}
		}

		if (!response.ok) {
			throw new HttpRequestError(payload?.error || `Request failed (${response.status}).`, {
				status: response.status,
				errcode: payload?.errcode ?? null
			});
		}

		return payload ?? {};
	}
}
