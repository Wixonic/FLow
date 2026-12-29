import { store } from "../../../../scripts/matrix/store.js";
import { element } from "../../../../scripts/lib/element.js";
import { userAvatar } from "./user.js";
import { TYPING_CONFIG } from "../../../../scripts/config.js";

export class TypingIndicator {
	sent = false;
	last_sent_at = 0;

	constructor(root, room_id) {
		this.root = root;
		this.room_id = room_id;
	}

	render() {
		const { root: typing_bar, room_id: room_id } = this;
		if (!typing_bar) return;
		const ids = store.getTypingUserIds(room_id);
		if (ids.length === 0) {
			typing_bar.hidden = true;
			typing_bar.replaceChildren();
			return;
		}
		// First typist avatar + name, then bouncing dots (no sentence).
		const first = store.getUserView(room_id, ids[0]);
		const rest = ids.length - 1;
		const label = rest > 0
			? `${first?.name ?? ids[0]} and ${rest} other${rest === 1 ? "" : "s"}`
			: (first?.name ?? ids[0]);
		const dots = element("span", "typing-dots");
		for (let i = 0; i < 3; i++) dots.append(element("span", "typing-dot"));
		typing_bar.replaceChildren(userAvatar(first, { presence: false }), element("span", "typing-name", label), dots);
		typing_bar.hidden = false;
	}

	stop() {
		const { room_id: room_id } = this;
		if (!this.sent || !store.client) return;
		this.sent = false;
		store.client.sendTyping(room_id, false, 0).catch(() => {});
	}

	update(has_text) {
		if (!has_text) {
			this.stop();
			return;
		}
		const now = Date.now();
		if (this.sent && now - this.last_sent_at <= TYPING_CONFIG.refresh_ms) return;
		this.sent = true;
		this.last_sent_at = now;
		store.client?.sendTyping(this.room_id, true, TYPING_CONFIG.timeout_ms).catch(() => {
			if (this.last_sent_at === now) this.sent = false;
		});
	}

	dispose() {
		this.stop();
		if (this.root) this.root.hidden = true;
	}
}
