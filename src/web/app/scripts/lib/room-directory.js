// Public directory of rooms and spaces: search, filter, join or open.

import { element } from "./element.js";
import { mediaCache } from "./media-cache.js";
import { showDialog } from "./media-cache-ui.js";
import { store } from "../matrix/store.js";
import { mxcToHttp } from "../matrix/mapping.js";

const SEARCH_DELAY_MILLISECONDS = 300;

export class RoomDirectoryDialog {
	#client;
	#onJoined;
	#filter = "spaces";
	#rooms = [];
	#requestSequence = 0;
	#searchTimer = null;

	#dialog = element("dialog", "media-cache-dialog room-directory");
	#search = element("input", "s-inp");
	#filterButtons = new Map();
	#status = element("p", "room-directory-status");
	#grid = element("div", "room-directory-grid");

	constructor(client, { onJoined } = {}) {
		this.#client = client;
		this.#onJoined = onJoined;
	}

	open() {
		this.#dialog.append(this.#buildHeader(), this.#buildBody());
		this.#dialog.addEventListener("close", () => {
			clearTimeout(this.#searchTimer);
			this.#dialog.remove();
		});
		showDialog(this.#dialog);
		void this.#load();
	}

	#buildHeader() {
		const header = element("div", "settings-top");
		const close = element("button", "hicon-btn", "×");
		close.type = "button";
		close.setAttribute("aria-label", "Close");
		close.addEventListener("click", () => this.#dialog.close());
		header.append(element("h4", null, "Explore rooms & spaces"), close);
		return header;
	}

	#buildBody() {
		this.#search.type = "search";
		this.#search.placeholder = "Search public spaces or rooms…";
		this.#search.setAttribute("aria-label", "Search public spaces or rooms");
		this.#search.addEventListener("input", () => {
			clearTimeout(this.#searchTimer);
			this.#searchTimer = setTimeout(() => void this.#load(), SEARCH_DELAY_MILLISECONDS);
		});

		const filters = element("div", "room-directory-filters");
		for (const [filter, label] of [["spaces", "Spaces"], ["all", "All rooms"]]) {
			const button = element("button", null, label);
			button.type = "button";
			button.addEventListener("click", () => {
				this.#filter = filter;
				this.#render();
			});
			this.#filterButtons.set(filter, button);
			filters.append(button);
		}

		const toolbar = element("div", "room-directory-toolbar");
		toolbar.append(this.#search, filters);

		this.#status.setAttribute("role", "status");

		const body = element("div", "settings-body");
		body.append(toolbar, this.#status, this.#grid);
		return body;
	}

	async #load() {
		const sequence = ++this.#requestSequence;
		const searchTerm = this.#search.value.trim();
		this.#grid.replaceChildren();
		this.#showStatus("Loading public directory…");

		try {
			const response = await this.#client.publicRooms(searchTerm ? { filter: { generic_search_term: searchTerm } } : {});
			if (sequence !== this.#requestSequence) return;
			this.#rooms = response?.chunk ?? [];
			this.#render();
		} catch (error) {
			if (sequence !== this.#requestSequence) return;
			this.#rooms = [];
			this.#showStatus(`Could not load the directory: ${error?.message ?? error}`, true);
		}
	}

	#render() {
		for (const [filter, button] of this.#filterButtons) button.setAttribute("aria-pressed", String(filter === this.#filter));

		const rooms = this.#filter === "spaces" ? this.#rooms.filter((room) => room.room_type === "m.space") : this.#rooms;
		this.#grid.replaceChildren(...rooms.map((room) => this.#buildCard(room)));
		this.#showStatus(rooms.length === 0 ? "No public spaces or rooms found." : "");
	}

	#showStatus(message, isError = false) {
		this.#status.textContent = message;
		this.#status.hidden = message === "";
		this.#status.classList.toggle("is-error", isError);
	}

	#buildCard(room) {
		const name = room.name || room.canonical_alias || room.room_id;

		const avatar = element("span", "room-directory-avatar", name.replace(/^[#!]/, "").charAt(0).toUpperCase() || "?");
		if (room.avatar_url) {
			const image = element("img");
			image.alt = "";
			image.addEventListener("error", () => image.remove());
			void mediaCache.bindAnimatedImage(image, mxcToHttp(this.#client, room.avatar_url), { kind: "avatar" }, { kind: "avatar" });
			avatar.append(image);
		}

		const identity = element("div", "room-directory-identity");
		identity.append(element("b", null, name), element("span", null, room.room_id.split(":").slice(1).join(":")));

		const header = element("div", "room-directory-card-header");
		header.append(avatar, identity);

		const members = room.num_joined_members ?? 0;
		const footer = element("div", "room-directory-card-footer");
		footer.append(element("span", null, `${members} ${members === 1 ? "member" : "members"}`), this.#buildJoinButton(room));

		const card = element("article", "room-directory-card");
		card.append(header, element("p", null, room.topic || "No description provided."), footer);
		return card;
	}

	#buildJoinButton(room) {
		const joined = store.getRoom(room.room_id)?.getMyMembership?.() === "join";
		const button = element("button", joined ? null : "media-cache-primary", joined ? "Open" : "Join");
		button.type = "button";
		button.addEventListener("click", async () => {
			button.disabled = true;
			button.textContent = joined ? "Opening…" : "Joining…";
			try {
				if (!joined) await store.joinRoom(room.room_id);
				this.#dialog.close();
				await this.#onJoined?.(room.room_id, { isSpace: room.room_type === "m.space" });
			} catch (error) {
				button.disabled = false;
				button.textContent = "Retry";
				this.#showStatus(`Could not join: ${error?.message ?? error}`, true);
			}
		});
		return button;
	}
}
