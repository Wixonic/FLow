// Link embed detection and rendering: YouTube facade, Apple Music preview,
// and standard OpenGraph cards via Matrix preview_url.
import { mediaCache } from "./media-cache.js";
import { store } from "../matrix/store.js";

const MAX_EMBEDS_PER_MESSAGE = 2;
const previewCache = new Map();

const hrefFor = (url) => String(url).startsWith("www.") ? `https://${url}` : String(url);

// Embeddable URLs from the plain body plus the <a href> targets of a
// formatted_body (a markdown link's body may only carry its label).
// URLs wrapped in <…> never embed (Discord behaviour), and code is ignored.
export const extractUrls = (text = "", formattedBody = null) => {
	const unique = [];
	const seen = new Set();
	const push = (raw) => {
		if (unique.length >= MAX_EMBEDS_PER_MESSAGE) return;
		const clean = String(raw).trim().replace(/[.,;:!?)\]]+$/, "");
		const href = hrefFor(clean);
		if (!/^https?:\/\//i.test(href) || /^https:\/\/matrix\.to\//i.test(href) || seen.has(href)) return;
		seen.add(href);
		unique.push(clean);
	};
	if (text) {
		const stripped = String(text)
			.replace(/<((?:https?:\/\/|www\.)[^\s>]+)>/g, " ")
			.replace(/```[\s\S]*?```/g, " ")
			.replace(/`[^`]+`/g, " ");
		for (const raw of stripped.match(/(?:https?:\/\/|www\.)[^\s<>()]+/g) ?? []) push(raw);
	}
	if (formattedBody && typeof DOMParser !== "undefined") {
		try {
			const parsed = new DOMParser().parseFromString(formattedBody, "text/html");
			for (const anchor of parsed.querySelectorAll("a[href]")) push(anchor.getAttribute("href") ?? "");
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
			const shortsMatch = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
			return shortsMatch ? shortsMatch[1] : null;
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

const fetchPreview = async (url) => {
	if (previewCache.has(url)) return previewCache.get(url);
	const promise = (async () => {
		const client = store.client;
		const baseUrl = client?.baseUrl ?? client?.getHomeserverUrl?.();
		const token = client?.getAccessToken?.();
		if (!baseUrl || !token) return null;
		try {
			const endpoint = new URL("/_matrix/client/v1/media/preview_url", baseUrl);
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
	previewCache.set(url, promise);
	return promise;
};

const bindPreviewImage = (img, mxcOrUrl) => {
	if (!mxcOrUrl) return;
	if (mxcOrUrl.startsWith("mxc://")) {
		try {
			const httpUrl = store.client?.mxcUrlToHttp?.(mxcOrUrl, 640, 360, "scale", false, false, true) ?? null;
			if (httpUrl) {
				void mediaCache.bindImage(img, httpUrl, { mxcUrl: mxcOrUrl, kind: "thumbnail", width: 640, height: 360, method: "scale" });
				return;
			}
		} catch {
			return;
		}
	}
	if (/^https?:\/\//i.test(mxcOrUrl)) {
		img.src = mxcOrUrl;
	}
};

const el = (tag, className, text) => {
	const node = document.createElement(tag);
	if (className) node.className = className;
	if (text !== undefined) node.textContent = text;
	return node;
};

const renderYouTubeCard = (url, videoId) => {
	const card = el("div", "link-embed link-embed-youtube");

	const stage = el("div", "embed-video-stage");
	const thumb = el("img", "embed-video-thumb");
	thumb.alt = "YouTube video thumbnail";
	thumb.loading = "lazy";
	thumb.src = `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;

	const badge = el("span", "embed-badge", "YOUTUBE");
	const playBtn = el("button", "media-play-btn");
	playBtn.type = "button";
	playBtn.setAttribute("aria-label", "Play YouTube video");
	playBtn.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>';

	const activate = () => {
		const iframe = document.createElement("iframe");
		iframe.className = "embed-iframe";
		iframe.src = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0`;
		iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture";
		iframe.allowFullscreen = true;
		iframe.loading = "lazy";
		stage.replaceChildren(iframe);
	};
	playBtn.addEventListener("click", activate);
	stage.append(thumb, badge, playBtn);

	const meta = el("div", "embed-meta");
	const titleLink = el("a", "embed-title unlink", "Watch on YouTube");
	titleLink.href = url;
	titleLink.target = "_blank";
	titleLink.rel = "noopener noreferrer";
	const domain = el("div", "embed-site", "youtube.com");
	meta.append(domain, titleLink);

	card.append(stage, meta);

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) return;
		if (preview["og:title"]) titleLink.textContent = preview["og:title"];
		if (preview["og:site_name"]) domain.textContent = preview["og:site_name"];
	});

	return card;
};

const renderAppleMusicCard = (url, embedUrl) => {
	const card = el("div", "link-embed link-embed-apple-music");

	const top = el("div", "embed-music-row");
	const art = el("img", "embed-music-art");
	art.alt = "";
	art.loading = "lazy";
	art.hidden = true;

	const info = el("div", "embed-music-info");
	const badge = el("div", "embed-site", "APPLE MUSIC");
	const titleLink = el("a", "embed-title unlink", "Open in Apple Music");
	titleLink.href = url;
	titleLink.target = "_blank";
	titleLink.rel = "noopener noreferrer";
	const desc = el("div", "embed-description");
	desc.hidden = true;

	const actions = el("div", "embed-music-actions");
	const toggleBtn = el("button", "embed-action-btn", "Preview");
	toggleBtn.type = "button";
	const openLink = el("a", "embed-action-btn ghost unlink", "Open");
	openLink.href = url;
	openLink.target = "_blank";
	openLink.rel = "noopener noreferrer";
	actions.append(toggleBtn, openLink);

	info.append(badge, titleLink, desc, actions);
	top.append(art, info);

	const playerSlot = el("div", "embed-music-player");
	playerSlot.hidden = true;
	let mounted = false;
	toggleBtn.addEventListener("click", () => {
		if (!mounted) {
			const iframe = document.createElement("iframe");
			iframe.className = "embed-apple-iframe";
			iframe.src = embedUrl;
			iframe.allow = "autoplay *; encrypted-media *; fullscreen *; clipboard-write";
			iframe.sandbox = "allow-forms allow-popups allow-same-origin allow-scripts allow-storage-access-by-user-activation allow-top-navigation-by-user-activation";
			iframe.loading = "lazy";
			playerSlot.append(iframe);
			mounted = true;
		}
		playerSlot.hidden = !playerSlot.hidden;
		toggleBtn.textContent = playerSlot.hidden ? "Preview" : "Hide preview";
	});

	card.append(top, playerSlot);

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) return;
		if (preview["og:title"]) titleLink.textContent = preview["og:title"];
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

const renderOpenGraphCard = (url, onNoVisibleEmbed = null) => {
	const card = el("div", "link-embed link-embed-og");
	card.hidden = true;

	let hostname = url;
	try { hostname = new URL(url).hostname.replace(/^www\./, ""); } catch { /* keep raw */ }

	void fetchPreview(url).then((preview) => {
		if (!card.isConnected || !preview) { onNoVisibleEmbed?.(); return; }
		const title = typeof preview["og:title"] === "string" ? preview["og:title"].trim() : "";
		const description = typeof preview["og:description"] === "string" ? preview["og:description"].trim() : "";
		const siteName = typeof preview["og:site_name"] === "string" ? preview["og:site_name"].trim() : hostname;
		const image = typeof preview["og:image"] === "string" ? preview["og:image"].trim() : "";
		if (!title && !description && !image) { onNoVisibleEmbed?.(); return; }

		const body = el("div", "embed-og-body");
		body.append(el("div", "embed-site", siteName || hostname));
		if (title) {
			const titleLink = el("a", "embed-title unlink", title);
			titleLink.href = url;
			titleLink.target = "_blank";
			titleLink.rel = "noopener noreferrer";
			body.append(titleLink);
		}
		if (description) body.append(el("div", "embed-description", description));

		card.append(body);
		if (image) {
			const img = el("img", "embed-og-thumb");
			img.alt = "";
			img.loading = "lazy";
			img.addEventListener("error", () => img.remove());
			bindPreviewImage(img, image);
			card.append(img);
		}
		card.hidden = false;
	});

	return card;
};

export const renderLinkEmbeds = (text, { formattedBody = null, onNoVisibleEmbed = null } = {}) => {
	const urls = extractUrls(text, formattedBody);
	if (urls.length === 0) return null;
	const container = el("div", "link-embeds");
	for (const rawUrl of urls) {
		const url = hrefFor(rawUrl);
		const ytId = parseYouTubeId(url);
		if (ytId) {
			container.append(renderYouTubeCard(url, ytId));
			continue;
		}
		const appleEmbed = parseAppleMusicEmbedUrl(url);
		if (appleEmbed) {
			container.append(renderAppleMusicCard(url, appleEmbed));
			continue;
		}
		container.append(renderOpenGraphCard(url, onNoVisibleEmbed));
	}
	return container;
};
