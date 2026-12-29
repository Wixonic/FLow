import { escapeHtml as esc, icon, mediaUrl, renderMarkdown, safeHttps } from "./embed-markup.js";
import { formatCounter } from "./embed-media.js";

const PRESET_BY_HOST = [
	{ preset: "youtube", icon: "yt", match: (host) => host === "youtu.be" || host === "youtube.com" || host.endsWith(".youtube.com") },
	{ preset: "github", icon: "github", match: (host) => host === "github.com" || host.endsWith(".github.com") },
	{ preset: "reddit", icon: "reddit", match: (host) => host === "reddit.com" || host.endsWith(".reddit.com") || host === "redd.it" },
	{ preset: "twitch", icon: "twitch", match: (host) => host === "twitch.tv" || host.endsWith(".twitch.tv") },
	{ preset: "instagram", icon: "instagram", match: (host) => host === "instagram.com" || host.endsWith(".instagram.com") },
	{ preset: "tiktok", icon: "tiktok", match: (host) => host === "tiktok.com" || host.endsWith(".tiktok.com") },
	{ preset: "matrix", icon: "matrix", match: (host) => host === "matrix.to" || host === "matrix.org" || host.endsWith(".matrix.org") }
];

const detectPreset = (url) => {
	try {
		const host = new URL(url).hostname.replace(/^www\./, "").toLowerCase();
		return PRESET_BY_HOST.find((entry) => entry.match(host)) || null;
	} catch {
		return null;
	}
};

const mediaArt = (card) => {
	const image = mediaUrl(card.image);
	if (image) {
		return `<img class="art" src="${esc(image)}" alt="${esc(card.imageAlt ?? card.title ?? "")}" loading="lazy" decoding="async" />`;
	}
	return `<div class="art ${esc(card.art || "art-dusk")}"></div>`;
};

const WAVE_HEIGHTS = [30, 55, 80, 45, 95, 60, 35, 70, 100, 50, 25, 65, 85, 40, 75, 55, 30, 62, 44, 26];
const renderCarousel = (card) => {
	const slides = Array.isArray(card.slides) ? card.slides : [];
	if (!slides.length) return "";
	const multi = slides.length > 1;
	const slides_html = slides.map((slide, index) => {
		const active = index === 0 ? " active" : "";
		const attrs = ` data-title="${esc(slide.title || "")}" data-sub="${esc(slide.sub || "")}"`;
		if (slide.type === "video") {
			return `<div class="eslide evideo${active}"${attrs} data-duration="${esc(slide.duration || "")}">
				${mediaArt(slide)}
				<div class="evignette"></div>
				${slide.duration ? `<span class="ebadge br">${esc(slide.duration)}</span>` : ""}
				<button class="eplay" type="button" aria-label="Play video">${icon("play")}</button>
				<div class="eprogress"></div>
			</div>`;
		}
		if (slide.type === "audio") {
			const art = slide.art || "art-cover1";
			const duration = slide.duration || "3:42";
			const image = mediaUrl(slide.image);
			const cover = image
				? `<img class="art" src="${esc(image)}" alt="${esc(slide.imageAlt ?? slide.title ?? "")}" loading="lazy" decoding="async" />`
				: `<div class="art ${esc(art)}"></div>`;
			const background = image
				? `<img class="art eaudio-bg" src="${esc(image)}" alt="" />`
				: `<div class="art ${esc(art)} eaudio-bg"></div>`;
			const bars = WAVE_HEIGHTS.map((height) => `<i style="--h:${height}%"></i>`).join("");
			return `<div class="eslide eaudio${active}"${attrs} data-duration="${esc(duration)}">
				${background}
				<div class="eaudio-in">
					<div class="eaudio-cover">${cover}</div>
					<div class="eaudio-title">${esc(slide.audioTitle || slide.title || "")}</div>
					<div class="eaudio-artist">${esc(slide.audioArtist || "")}</div>
					<div class="eaudio-row">
						<button class="eplay" type="button" aria-label="Play audio">
							${icon("play", "ico-play")}
							${icon("pause", "ico-pause")}
						</button>
						<span class="ewave" aria-hidden="true">${bars}</span>
						<span class="etime">0:00 / ${esc(duration)}</span>
					</div>
				</div>
			</div>`;
		}
		return `<div class="eslide${active}"${attrs}>${mediaArt(slide)}</div>`;
	}).join("");

	const dots = slides.map((_, index) => `<button type="button"${index === 0 ? ` class="active"` : ""} aria-label="Item ${index + 1}"></button>`).join("");
	const first = slides[0];
	return `<article class="ecard ecar" data-carousel>
		<div class="estage">
			${slides_html}
			<span class="ebadge tr" data-counter>${formatCounter(0, slides.length)}</span>
		</div>
		<div class="ecarmeta">
			<div class="txt"><b data-car-title>${esc(first.title || "")}</b><span data-car-sub>${esc(first.sub || "")}</span></div>
			<div class="enav">
				<button class="earrowbtn" type="button" data-prev aria-label="Previous item" disabled>${icon("caret-left")}</button>
				<div class="edots">${dots}</div>
				<button class="earrowbtn" type="button" data-next aria-label="Next item"${multi ? "" : " disabled"}>${icon("caret-right")}</button>
			</div>
		</div>
	</article>`;
};

const renderImage = (card) => {
	const href = safeHttps(card.href);
	const media = `<div class="emedia">${mediaArt(card)}</div>`;
	const caption = `<div class="ecap">
		<div class="txt"><b>${esc(card.title)}</b>${card.subtitle ? `<span>${esc(card.subtitle)}</span>` : ""}</div>
		${href ? `<span class="go">${icon("arrow")}</span>` : ""}
	</div>`;
	return href
		? `<a class="ecard eimage" href="${esc(href)}" target="_blank" rel="noopener noreferrer">${media}${caption}</a>`
		: `<article class="ecard eimage">${media}${caption}</article>`;
};

const parseYouTubeId = (value) => {
	try {
		const parsed = new URL(value);
		const host = parsed.hostname.replace(/^www\./, "").toLowerCase();
		if (host === "youtu.be") {
			const id = parsed.pathname.slice(1).split("/")[0];
			return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : "";
		}
		if (host === "youtube.com" || host === "m.youtube.com" || host === "youtube-nocookie.com") {
			if (parsed.pathname === "/watch") {
				const id = parsed.searchParams.get("v") || "";
				return /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : "";
			}
			const match = parsed.pathname.match(/^\/(?:shorts|embed|live)\/([a-zA-Z0-9_-]{11})/);
			return match ? match[1] : "";
		}
	} catch {
		return "";
	}
	return "";
};

const renderYoutube = (card) => {
	const url = safeHttps(card.url) || "https://www.youtube.com/";
	const video_id = /^[a-zA-Z0-9_-]{11}$/.test(card.videoId || "") ? card.videoId : parseYouTubeId(url);
	return `<article class="ecard eyt" data-yt data-video-id="${esc(video_id)}" data-video-url="${esc(url)}">
		<div class="estage">
			${mediaArt(card)}
			<div class="evignette"></div>
			<span class="eytmark" aria-hidden="true">${icon("yt")}</span>
			${card.duration ? `<span class="ebadge br">${esc(card.duration)}</span>` : ""}
			<button class="eplay" type="button" aria-label="Play on YouTube">${icon("play")}</button>
		</div>
		<div class="eytmeta">
			<div class="txt"><b>${esc(card.title)}</b>${card.sub ? `<span class="sub">${esc(card.sub)}</span>` : ""}</div>
			<a class="ext" href="${esc(url)}" target="_blank" rel="noopener noreferrer" aria-label="Open on YouTube" title="Open on YouTube">${icon("arrow")}</a>
		</div>
	</article>`;
};

const isSafeFavicon = (value) => /^data:image\/(png|jpeg|webp|gif|x-icon|svg\+xml);base64,/i.test(String(value || "")) || Boolean(safeHttps(value));

const renderLinks = (card) => {
	const items = (Array.isArray(card.items) ? card.items : []).map((item) => {
		const href = safeHttps(item.url);
		if (!href) return "";
		const preset = detectPreset(href);
		let tile;
		if (preset) {
			tile = `<span class="elico p-${preset.preset}">${icon(preset.icon)}</span>`;
		} else if (isSafeFavicon(item.favicon)) {
			tile = `<span class="elico fav"><img src="${esc(item.favicon)}" alt="" width="18" height="18" /></span>`;
		} else {
			const host = new URL(href).hostname.replace(/^www\./, "");
			const initial = (host || item.label || "?").charAt(0).toUpperCase();
			tile = `<span class="elico fav"><span class="fallback">${esc(initial)}</span></span>`;
		}
		return `<a class="elink" href="${esc(href)}" target="_blank" rel="noopener noreferrer">
			${tile}
			<span class="elt"><b>${esc(item.label)}</b>${item.subtitle ? `<span>${esc(item.subtitle)}</span>` : ""}</span>
			<span class="earr">${icon("arrow")}</span>
		</a>`;
	}).filter(Boolean).join("");
	if (!items) return "";
	return `<article class="ecard elinks">
		<div class="ehead"><span class="ekick">LINKS</span></div>
		${items}
	</article>`;
};

export const renderCard = (card) => {
	switch (card.type) {
		case "note": {
			const body = String(card.body || "").trim();
			if (!body) return "";
			return `<article class="ecard enote">
				<span class="ekick">NOTE</span>
				${card.title ? `<h3>${esc(card.title)}</h3>` : ""}
				${renderMarkdown(body)}
			</article>`;
		}
		case "carousel":
			return renderCarousel(card);
		case "image":
			return renderImage(card);
		case "youtube":
			return renderYoutube(card);
		case "links":
			return renderLinks(card);
		default:
			return "";
	}
};
