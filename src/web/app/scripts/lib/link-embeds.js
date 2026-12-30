// Link embed detection and rendering: YouTube facade, Apple Music preview,
// and standard OpenGraph cards via Matrix preview_url.
import { applyIcon } from "./icon.js";
import { mediaCache } from "./media-cache.js";
import { store } from "../matrix/store.js";

const MAX_EMBEDS_PER_MESSAGE = 2;
const preview_cache = new Map();

const hrefFor = (url) => String(url).startsWith("www.") ? `https://${url}` : String(url);

// Embeddable URLs from the plain body plus the <a href> targets of a
// formatted_body (a markdown link's body may only carry its label).
// URLs written inside <…> never embed (Discord behaviour), whether a
// standalone <url> or an angle destination of [label](<url>); bare URLs
// and plain [label](url) destinations do.
export const extractUrls = (text = "", formatted_body = null) => {
	const unique = [];
	const seen = new Set();
	const suppressed = new Set();
	const cleanUrl = (raw) => {
		let clean = String(raw).trim().replace(/[.,;:!?\]]+$/, "");
		while (clean.endsWith(")") && (clean.split(")").length - 1) > (clean.split("(").length - 1)) {
			clean = clean.slice(0, -1).replace(/[.,;:!?\]]+$/, "");
		}
		return clean;
	};
	const push = (raw) => {
		if (unique.length >= MAX_EMBEDS_PER_MESSAGE) return;
		const clean = cleanUrl(raw);
		const href = hrefFor(clean);
		if (!/^https?:\/\//i.test(href) || /^https:\/\/matrix\.to\//i.test(href) || seen.has(href)) return;
		seen.add(href);
		unique.push(clean);
	};
	const suppress = (raw) => {
		const href = hrefFor(cleanUrl(raw));
		if (/^https?:\/\//i.test(href)) suppressed.add(href);
	};
	if (text) {
		const stripped = String(text)
			.replace(/```[\s\S]*?```/g, " ")
			.replace(/`[^`]+`/g, " ");
		const url_pattern = /\[[^\]]*\]\(\s*<((?:https?:\/\/|www\.)[^\s>]+)>\s*\)|\[[^\]]*\]\(((?:https?:\/\/|www\.)(?:[^\s()]|\([^\s()]*\))+)\)|<((?:https?:\/\/|www\.)[^\s>]+)>|((?:https?:\/\/|www\.)(?:[^\s()]|\([^\s()]*\))+)/g;
		for (const match of stripped.matchAll(url_pattern)) {
			const suppressed_url = match[1] ?? match[3];
			if (suppressed_url) {
				suppress(suppressed_url);
				continue;
			}
			const url = match[2] ?? match[4];
			if (url) push(url);
		}
	}
	if (formatted_body && typeof DOMParser !== "undefined") {
		try {
			const parsed = new DOMParser().parseFromString(formatted_body, "text/html");
			for (const anchor of parsed.querySelectorAll("a[href]")) {
				if (anchor.hasAttribute("data-angle") || anchor.hasAttribute("data-angle-destination")) continue;
				const href = hrefFor(cleanUrl(anchor.getAttribute("href") ?? ""));
				if (suppressed.has(href)) continue;
				push(href);
			}
		} catch {
			// Malformed formatted_body: the plain-body URLs above still apply.
		}
	}
	return unique;
};

const parseYouTubeId = (url) => {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
		if (host === "youtu.be") {
			const id = parsed.pathname.slice(1).split("/")[0];
			return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
		}
		if (host === "youtube.com" || host === "m.youtube.com" || host === "youtube-nocookie.com") {
			if (parsed.pathname === "/watch") {
				const id = parsed.searchParams.get("v");
				return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
			}
			const shorts_match = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
			return shorts_match ? shorts_match[1] : null;
		}
	} catch {
		return null;
	}
	return null;
};

const parseAppleMusicEmbedUrl = (url) => {
	try {
		const parsed = new URL(url);
		const host = parsed.hostname.toLowerCase();
		if (host !== "music.apple.com") return null;
		if (!/^\/[a-z]{2}\/(song|album|playlist|music-video)\//.test(parsed.pathname) && !/^\/(song|album|playlist)\//.test(parsed.pathname)) {
			return null;
		}
		return `https://embed.music.apple.com${parsed.pathname}${parsed.search}`;
	} catch {
		return null;
	}
};

// Recognized platforms, keyed by normalized hostname (www stripped). The
// displayed domain always comes from this URL-derived host, never from a
// page's og:site_name, which the linked site controls.
const PLATFORM_BY_HOSTNAME = new Map([
	["youtube.com", { id: "youtube", label: "YouTube", icon: "youtube" }],
	["youtu.be", { id: "youtube", label: "YouTube", icon: "youtube" }],
	["youtube-nocookie.com", { id: "youtube", label: "YouTube", icon: "youtube" }],
	["twitch.tv", { id: "twitch", label: "Twitch", icon: "twitch" }],
	["clips.twitch.tv", { id: "twitch", label: "Twitch", icon: "twitch" }],
	["tiktok.com", { id: "tiktok", label: "TikTok", icon: "tiktok" }],
	["m.tiktok.com", { id: "tiktok", label: "TikTok", icon: "tiktok" }],
	["vm.tiktok.com", { id: "tiktok", label: "TikTok", icon: "tiktok" }],
	["vt.tiktok.com", { id: "tiktok", label: "TikTok", icon: "tiktok" }],
	["instagram.com", { id: "instagram", label: "Instagram", icon: "instagram" }],
	["github.com", { id: "github", label: "GitHub", icon: "github" }],
	["reddit.com", { id: "reddit", label: "Reddit", icon: "reddit" }],
	["old.reddit.com", { id: "reddit", label: "Reddit", icon: "reddit" }],
	["np.reddit.com", { id: "reddit", label: "Reddit", icon: "reddit" }],
	["redd.it", { id: "reddit", label: "Reddit", icon: "reddit" }],
	["wakatime.com", { id: "wakatime", label: "Wakatime", icon: "wakatime" }],
	["discord.com", { id: "discord", label: "Discord", icon: "discord" }],
	["canary.discord.com", { id: "discord", label: "Discord", icon: "discord" }],
	["ptb.discord.com", { id: "discord", label: "Discord", icon: "discord" }],
	["discord.gg", { id: "discord", label: "Discord", icon: "discord" }],
	["discordapp.com", { id: "discord", label: "Discord", icon: "discord" }],
	["matrix.org", { id: "matrix", label: "Matrix", icon: "matrix" }]
]);

const hostnameOf = (raw_url) => {
	try {
		return new URL(hrefFor(raw_url)).hostname.replace(/^www\./, "").toLowerCase();
	} catch {
		return "";
	}
};

export const platformForUrl = (raw_url) => {
	const hostname = hostnameOf(raw_url);
	if (!hostname) return null;
	if (hostname === "flow.wixonic.fr" || hostname.endsWith(".flow.wixonic.fr")) {
		return { id: "flow", label: "FLow", icon: "flow", domain: hostname };
	}
	const platform = PLATFORM_BY_HOSTNAME.get(hostname);
	return platform ? { ...platform, domain: hostname } : null;
};

const pathSegments = (raw_url) => {
	try {
		return new URL(hrefFor(raw_url)).pathname.split("/").filter(Boolean);
	} catch {
		return [];
	}
};

const TWITCH_RESERVED_SEGMENTS = new Set([
	"directory", "watch", "following", "settings", "login", "signup", "clips", "videos", "search", "inventory", "drops", "subscribe", "turbo", "gift", "prime", "jobs", "about", "legal", "privacy", "terms"
]);

export const twitchEmbedUrl = (raw_url, parent_hostname) => {
	const hostname = hostnameOf(raw_url);
	const segments = pathSegments(raw_url);
	const parent = encodeURIComponent(parent_hostname || "localhost");
	if (hostname === "clips.twitch.tv" && segments[0]) {
		return `https://clips.twitch.tv/embed?clip=${encodeURIComponent(segments[0])}&parent=${parent}&autoplay=true`;
	}
	if (hostname !== "twitch.tv") return null;
	const clip_index = segments.indexOf("clip");
	if (clip_index >= 0 && segments[clip_index + 1]) {
		return `https://clips.twitch.tv/embed?clip=${encodeURIComponent(segments[clip_index + 1])}&parent=${parent}&autoplay=true`;
	}
	if (segments[0] === "videos" && /^\d+$/.test(segments[1] ?? "")) {
		return `https://player.twitch.tv/?video=${segments[1]}&parent=${parent}&autoplay=true`;
	}
	if (segments.length === 1 && !TWITCH_RESERVED_SEGMENTS.has(segments[0]) && /^[\w-]+$/.test(segments[0])) {
		return `https://player.twitch.tv/?channel=${encodeURIComponent(segments[0])}&parent=${parent}&autoplay=true`;
	}
	return null;
};

export const tiktokEmbedUrl = (raw_url) => {
	if (!hostnameOf(raw_url).endsWith("tiktok.com")) return null;
	const match = pathSegments(raw_url).join("/").match(/(?:^|\/)video\/(\d+)$/);
	return match ? `https://www.tiktok.com/embed/v2/${match[1]}/` : null;
};

export const instagramEmbedUrl = (raw_url) => {
	if (hostnameOf(raw_url) !== "instagram.com") return null;
	const segments = pathSegments(raw_url);
	const kind = segments[0] === "reels" ? "reel" : segments[0];
	if ((kind === "p" || kind === "reel") && /^[\w-]+$/.test(segments[1] ?? "")) {
		return `https://www.instagram.com/${kind}/${segments[1]}/embed/captioned/`;
	}
	return null;
};

// Brand chip mirroring the social buttons on wixonic.fr/links.
const brandBadge = (platform) => {
	if (!platform) return null;
	const chip = el("span", "embed-brand-badge");
	chip.dataset.platform = platform.id;
	chip.setAttribute("role", "img");
	chip.setAttribute("aria-label", platform.label);
	const icon_el = el("span", "embed-brand-icon");
	void applyIcon(icon_el, platform.icon, "");
	chip.append(icon_el);
	return chip;
};

const fetchPreview = async (url) => {
	if (preview_cache.has(url)) return preview_cache.get(url);
	const promise = (async () => {
		const client = store.client;
		const base_url = client?.baseUrl ?? client?.getHomeserverUrl?.();
		const token = client?.getAccessToken?.();
		if (!base_url || !token) return null;
		try {
			const endpoint = new URL("/_matrix/client/v1/media/preview_url", base_url);
			endpoint.searchParams.set("url", url);
			const response = await fetch(endpoint, {
				headers: { Authorization: `Bearer ${token}` }
			});
			if (!response.ok) return null;
			const data = await response.json();
			return data && typeof data === "object" ? data : null;
		} catch {
			return null;
		}
	})();
	preview_cache.set(url, promise);
	return promise;
};

const bindPreviewImage = (img, mxc_or_url) => {
	if (!mxc_or_url) return;
	if (mxc_or_url.startsWith("mxc://")) {
		try {
			const http_url = store.client?.mxcUrlToHttp?.(mxc_or_url, 640, 360, "scale", false, false, true) ?? null;
			if (http_url) {
				void mediaCache.bindImage(img, http_url, { mxcUrl: mxc_or_url, kind: "thumbnail", width: 640, height: 360, method: "scale" });
				return;
			}
		} catch {
			return;
		}
	}
	if (/^https?:\/\//i.test(mxc_or_url)) {
		img.src = mxc_or_url;
	}
};

const el = (tag, class_name, text) => {
	const node = document.createElement(tag);
	if (class_name) node.className = class_name;
	if (text !== undefined) node.textContent = text;
	return node;
};

const renderYouTubeCard = (url, video_id) => {
	const card = el("div", "link-embed link-embed-youtube");

	const stage = el("div", "embed-video-stage");
	const thumb = el("img", "embed-video-thumb");
	thumb.alt = "YouTube video thumbnail";
	thumb.loading = "lazy";
	thumb.src = `https://i.ytimg.com/vi/${video_id}/hqdefault.jpg`;

	const platform = platformForUrl(url);
	const badge = brandBadge(platform);
	const play_btn = el("button", "media-play-btn");
	play_btn.type = "button";
	play_btn.setAttribute("aria-label", "Play YouTube video");
	void applyIcon(play_btn, "play", "Play");

	const activate = () => {
		const iframe = document.createElement("iframe");
		iframe.className = "embed-iframe";
		iframe.src = `https://www.youtube-nocookie.com/embed/${video_id}?autoplay=1&rel=0`;
		iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture";
		iframe.allowFullscreen = true;
		iframe.loading = "lazy";
		stage.replaceChildren(iframe);
	};
	play_btn.addEventListener("click", activate);
	stage.append(thumb, ...(badge ? [badge] : []), play_btn);

	const meta = el("div", "embed-meta");
	const title_link = el("a", "embed-title unlink", "Watch on YouTube");
	title_link.href = url;
	title_link.target = "_blank";
	title_link.rel = "noopener noreferrer";
	const domain = el("div", "embed-site", platform?.domain ?? "youtube.com");
	meta.append(domain, title_link);

	card.append(stage, meta);

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) return;
		if (preview["og:title"]) title_link.textContent = preview["og:title"];
	});

	return card;
};

const renderAppleMusicCard = (url, embed_url) => {
	const card = el("div", "link-embed link-embed-apple-music");

	const top = el("div", "embed-music-row");
	const art = el("img", "embed-music-art");
	art.alt = "";
	art.loading = "lazy";
	art.hidden = true;

	const info = el("div", "embed-music-info");
	const badge = el("div", "embed-site", "APPLE MUSIC");
	const title_link = el("a", "embed-title unlink", "Open in Apple Music");
	title_link.href = url;
	title_link.target = "_blank";
	title_link.rel = "noopener noreferrer";
	const desc = el("div", "embed-description");
	desc.hidden = true;

	const actions = el("div", "embed-music-actions");
	const toggle_btn = el("button", "embed-action-btn", "Preview");
	toggle_btn.type = "button";
	const open_link = el("a", "embed-action-btn ghost unlink", "Open");
	open_link.href = url;
	open_link.target = "_blank";
	open_link.rel = "noopener noreferrer";
	actions.append(toggle_btn, open_link);

	info.append(badge, title_link, desc, actions);
	top.append(art, info);

	const player_slot = el("div", "embed-music-player");
	player_slot.hidden = true;
	let mounted = false;
	toggle_btn.addEventListener("click", () => {
		if (!mounted) {
			const iframe = document.createElement("iframe");
			iframe.className = "embed-apple-iframe";
			iframe.src = embed_url;
			iframe.allow = "autoplay *; encrypted-media *; fullscreen *; clipboard-write";
			iframe.sandbox = "allow-forms allow-popups allow-same-origin allow-scripts allow-storage-access-by-user-activation allow-top-navigation-by-user-activation";
			iframe.loading = "lazy";
			player_slot.append(iframe);
			mounted = true;
		}
		player_slot.hidden = !player_slot.hidden;
		toggle_btn.textContent = player_slot.hidden ? "Preview" : "Hide preview";
	});

	card.append(top, player_slot);

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) return;
		if (preview["og:title"]) title_link.textContent = preview["og:title"];
		if (preview["og:description"]) {
			desc.textContent = preview["og:description"];
			desc.hidden = false;
		}
		if (preview["og:image"]) {
			art.hidden = false;
			art.addEventListener("error", () => { art.hidden = true; });
			bindPreviewImage(art, preview["og:image"]);
		}
	});

	return card;
};

const renderFacadeCard = ({ url, platform, embed_url, fallback_title, allow = "autoplay; encrypted-media; picture-in-picture" }) => {
	const card = el("div", `link-embed link-embed-facade link-embed-${platform.id}`);

	const stage = el("div", "embed-video-stage");
	const thumb = el("img", "embed-video-thumb");
	thumb.alt = "";
	thumb.loading = "lazy";
	thumb.hidden = true;
	const badge = brandBadge(platform);
	const play_btn = el("button", "media-play-btn");
	play_btn.type = "button";
	play_btn.setAttribute("aria-label", `Play on ${platform.label}`);
	void applyIcon(play_btn, "play", "Play");
	const activate = () => {
		const iframe = document.createElement("iframe");
		iframe.className = "embed-iframe";
		iframe.src = embed_url;
		iframe.allow = allow;
		iframe.allowFullscreen = true;
		iframe.loading = "lazy";
		stage.replaceChildren(iframe);
	};
	play_btn.addEventListener("click", activate);
	stage.append(thumb, ...(badge ? [badge] : []), play_btn);

	const meta = el("div", "embed-meta");
	const domain = el("div", "embed-site", platform.domain);
	const title_link = el("a", "embed-title unlink", fallback_title);
	title_link.href = url;
	title_link.target = "_blank";
	title_link.rel = "noopener noreferrer";
	meta.append(domain, title_link);
	card.append(stage, meta);

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) return;
		if (preview["og:title"]) title_link.textContent = preview["og:title"];
		if (preview["og:image"]) {
			bindPreviewImage(thumb, preview["og:image"]);
			thumb.hidden = false;
			thumb.addEventListener("error", () => { thumb.hidden = true; });
		}
	});

	return card;
};

const renderOpenGraphCard = (url, platform, on_no_visible_embed = null) => {
	const card = el("div", "link-embed link-embed-og");
	card.hidden = true;

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) { on_no_visible_embed?.(); return; }
		const title = typeof preview["og:title"] === "string" ? preview["og:title"].trim() : "";
		const description = typeof preview["og:description"] === "string" ? preview["og:description"].trim() : "";
		const image = typeof preview["og:image"] === "string" ? preview["og:image"].trim() : "";
		if (!title && !description && !image) { on_no_visible_embed?.(); return; }

		const body = el("div", "embed-og-body");
		const site_row = el("div", "embed-site-row");
		const domain = el("div", "embed-site", platform?.domain ?? hostnameOf(url));
		const badge = brandBadge(platform);
		site_row.append(...(badge ? [badge] : []), domain);
		body.append(site_row);
		if (title) {
			const title_link = el("a", "embed-title unlink", title);
			title_link.href = url;
			title_link.target = "_blank";
			title_link.rel = "noopener noreferrer";
			body.append(title_link);
		}
		if (description) body.append(el("div", "embed-description", description));

		card.append(body);
		if (image) {
			const thumb_wrap = el("div", "embed-og-thumb-wrap");
			const img = el("img", "embed-og-thumb");
			img.alt = "";
			img.loading = "lazy";
			img.addEventListener("error", () => {
				// Keep the badge visible inline when its thumbnail goes away.
				if (badge?.parentElement === thumb_wrap) site_row.prepend(badge);
				thumb_wrap.remove();
			});
			bindPreviewImage(img, image);
			thumb_wrap.append(img);
			if (badge) thumb_wrap.append(badge);
			card.append(thumb_wrap);
		}
		card.hidden = false;
	});

	return card;
};

export const renderLinkEmbeds = (text, { formattedBody: formatted_body = null, onNoVisibleEmbed: on_no_visible_embed = null } = {}) => {
	const urls = extractUrls(text, formatted_body);
	if (urls.length === 0) return null;
	const container = el("div", "link-embeds");
	for (const raw_url of urls) {
		const url = hrefFor(raw_url);
		const yt_id = parseYouTubeId(url);
		if (yt_id) {
			container.append(renderYouTubeCard(url, yt_id));
			continue;
		}
		const platform = platformForUrl(url);
		const parent_hostname = globalThis.location?.hostname || "localhost";
		const twitch_embed = platform?.id === "twitch" ? twitchEmbedUrl(url, parent_hostname) : null;
		if (twitch_embed) {
			container.append(renderFacadeCard({ url, platform, embed_url: twitch_embed, fallback_title: "Watch on Twitch" }));
			continue;
		}
		const tiktok_embed = platform?.id === "tiktok" ? tiktokEmbedUrl(url) : null;
		if (tiktok_embed) {
			container.append(renderFacadeCard({ url, platform, embed_url: tiktok_embed, fallback_title: "Watch on TikTok" }));
			continue;
		}
		const instagram_embed = platform?.id === "instagram" ? instagramEmbedUrl(url) : null;
		if (instagram_embed) {
			container.append(renderFacadeCard({ url, platform, embed_url: instagram_embed, fallback_title: "View on Instagram", allow: "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" }));
			continue;
		}
		const apple_embed = parseAppleMusicEmbedUrl(url);
		if (apple_embed) {
			container.append(renderAppleMusicCard(url, apple_embed));
			continue;
		}
		container.append(renderOpenGraphCard(url, platform, on_no_visible_embed));
	}
	return container;
};
