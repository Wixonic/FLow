import { HttpClient } from "../../../shared/http-client.js";

const clients = new WeakMap();
const roomPath = (room_id) => `/_flow/v1/rooms/${encodeURIComponent(room_id)}/moderation`;
const spacePath = (space_id) => `/_flow/v1/spaces/${encodeURIComponent(space_id)}/moderation`;
const dossierPath = (room_id, dossier_id) => `${roomPath(room_id)}/dossiers/${encodeURIComponent(dossier_id)}`;

export class ModerationApi {
	#room_overviews = new Map();
	#space_overviews = new Map();
	#http_client;

	constructor(client) {
		this.#http_client = new HttpClient(client);
	}

	static forClient(client) {
		if (!client) return new ModerationApi(null);
		if (!clients.has(client)) clients.set(client, new ModerationApi(client));
		return clients.get(client);
	}

	invalidate(room_id = null) {
		// A pending space request or a newly added room can change the aggregate.
		this.#space_overviews.clear();
		if (room_id) this.#room_overviews.delete(roomPath(room_id));
		else this.#room_overviews.clear();
	}

	#request(method, path, body) {
		return this.#http_client.request(method, path, { body, allow_non_json: true });
	}

	#overview(cache, path, force) {
		if (!force && cache.has(path)) return cache.get(path);
		const pending = this.#request("GET", path).catch((error) => {
			if (cache.get(path) === pending) cache.delete(path);
			throw error;
		});
		cache.set(path, pending);
		return pending;
	}

	roomOverview(room_id, { force = false } = {}) {
		return this.#overview(this.#room_overviews, roomPath(room_id), force);
	}

	spaceOverview(space_id, { force = false } = {}) {
		return this.#overview(this.#space_overviews, spacePath(space_id), force);
	}

	reportMessage(room_id, event_id, body) {
		return this.#request("POST", `/_matrix/client/v3/rooms/${encodeURIComponent(room_id)}/report/${encodeURIComponent(event_id)}`, body);
	}

	listRoomDossiers(room_id, status) {
		return this.#request("GET", `${roomPath(room_id)}/dossiers?status=${encodeURIComponent(status)}`);
	}

	listSpaceDossiers(space_id, status) {
		return this.#request("GET", `${spacePath(space_id)}/dossiers?status=${encodeURIComponent(status)}`);
	}

	fetchDossier(room_id, dossier_id) {
		return this.#request("GET", dossierPath(room_id, dossier_id));
	}

	resolveDossier(room_id, dossier_id, body) {
		return this.#request("POST", `${dossierPath(room_id, dossier_id)}/resolve`, body);
	}

	dismissDossier(room_id, dossier_id) {
		return this.#request("POST", `${dossierPath(room_id, dossier_id)}/dismiss`, {});
	}

	reopenDossier(room_id, dossier_id) {
		return this.#request("POST", `${dossierPath(room_id, dossier_id)}/reopen`, {});
	}

	addDossierNote(room_id, dossier_id, text) {
		return this.#request("POST", `${dossierPath(room_id, dossier_id)}/notes`, { text });
	}
}
