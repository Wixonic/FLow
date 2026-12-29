import { element } from "../../../../scripts/lib/element.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { resolveMxcHttp } from "./message-media-source.js";

export const buildReactionPills = (reactions, event_id) => {
	const pills = element("div", "reactions");
	for (const reaction of reactions) {
		const pill = element("button", `reaction${reaction.mine ? " selected" : ""}`);
		pill.dataset.messageId = event_id;
		pill.dataset.key = reaction.key;
		pill.dataset.fallback = reaction.fallback ?? reaction.key;
		pill.type = "button";

		const custom_mxc = reaction.displayKey?.startsWith("mxc://") ? reaction.displayKey : null;
		const fallback_text = reaction.fallback ?? (reaction.key.startsWith("flow:") ? "✨" : reaction.key);

		if (custom_mxc) {
			pill.title = reaction.flowEmoji?.shortcode ? `:${reaction.flowEmoji.shortcode}:` : fallback_text;
			const http_url = resolveMxcHttp(custom_mxc, { width: 48, height: 48, method: "scale" });
			if (http_url) {
				const img = element("img", "reaction-emoji-img");
				img.alt = fallback_text;
				img.addEventListener("error", () => {
					img.replaceWith(document.createTextNode(fallback_text));
				});
				void mediaCache.bindAnimatedImage(img, http_url, { mxcUrl: custom_mxc, kind: "thumbnail", width: 48, height: 48, method: "scale" }, { kind: "gif", hoverContext: ".message" });
				pill.append(img);
			} else {
				pill.append(element("span", "reaction-emoji", fallback_text));
			}
		} else {
			pill.append(element("span", "reaction-emoji", fallback_text));
		}

		pill.append(element("span", "reaction-count", String(reaction.count)));
		pills.append(pill);
	}
	return pills;
};
