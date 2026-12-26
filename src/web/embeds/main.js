import { configuration } from "../shared/configuration.js";
import { escapeHtml } from "../shared/markup.js";
import { fetchPublicProfile, renderPublicProfileCard } from "../shared/public-profile.js";

(async () => {
	"use strict";

	const root = document.getElementById("embed-root");
	if (!root) return;

	/* ---------- Route + profile ---------- */
	const decodePart = (value) => {
		try { return decodeURIComponent(value); } catch { return value; }
	};
	const parseRoute = () => {
		const path = location.pathname.replace(/\/+$/, "") || "/";
		const parts = path.split("/").filter(Boolean);
		if (parts[0] !== "embed") return { route: "standard", id: decodePart(parts[0] || "") };
		if (parts[1] === "contact") return { route: "contact", id: decodePart(parts[2] || "") };
		if (parts[1] === "full") return { route: "full", id: decodePart(parts[2] || "") };
		return { route: "standard", id: decodePart(parts[1] || "") };
	};

	const { route, id } = parseRoute();
	document.documentElement.dataset.route = route;

	/* ---------- Full page: natural height notification ---------- */
	const notifyFullHeight = (profileId) => {
		if (route !== "full" || window.parent === window) return;
		let targetOrigin = "*";
		try {
			const referrerOrigin = document.referrer ? new URL(document.referrer).origin : null;
			if (referrerOrigin && referrerOrigin !== "null") targetOrigin = referrerOrigin;
		} catch {
			// Keep the wildcard origin when the referrer is not a usable URL.
		}
		const notify = () => {
			const embed = root.querySelector(".embed");
			const height = Math.ceil((embed || root).getBoundingClientRect().height);
			window.parent.postMessage({
				type: "flow:embed:resize",
				id: profileId,
				route: "full",
				height
			}, targetOrigin);
		};
		new ResizeObserver(notify).observe(document.body);
		notify();
	};

	// Production shows real data only: the cards and the contact form below have no backend yet.
	if (!configuration.development) {
		const publicProfile = await fetchPublicProfile(id).catch(() => null);
		const content = publicProfile
			? renderPublicProfileCard(publicProfile, { messageButton: true })
			: `<p class="eunavailable">This profile isn’t available.</p>`;
		root.innerHTML = route === "full"
			? `<div class="embed" data-embed-route="full"><div class="estack">${content}</div></div>`
			: `<div class="embed embed-page" data-embed-route="${route}"><div class="epage">${content}</div></div>`;
		if (publicProfile) document.title = `${publicProfile.displayName || publicProfile.handle} • FLow`;
		notifyFullHeight(id);
		return;
	}

	const { getProfile } = await import("./data.js");
	const profile = getProfile(id);
	document.title = `${profile.displayName} • FLow`;

	/* ---------- Color helpers ---------- */
	const hexToRgb = (hex) => {
		let h = String(hex).trim().replace("#", "");
		if (h.length === 3) h = h.split("").map((c) => c + c).join("");
		if (h.length !== 6) return [0, 0, 0];
		return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
	};
	const normalizeHex = (value, fallback) => {
		const h = String(value ?? "").trim().replace("#", "");
		return /^[0-9a-f]{3}$/i.test(h) || /^[0-9a-f]{6}$/i.test(h) ? `#${h.toLowerCase()}` : fallback;
	};
	const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
	const luminance = (hex) => { const [r, g, b] = hexToRgb(hex); return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b); };
	const contrast = (a, b) => { const l1 = luminance(a), l2 = luminance(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
	const inkOn = (accent) => (contrast(accent, "#ffffff") > contrast(accent, "#000000") ? "#ffffff" : "#000000");

	const applyTheme = (theme) => {
		const bg = normalizeHex(theme?.bg, "#050506");
		const tx = normalizeHex(theme?.text, "#ffffff");
		const ac = normalizeHex(theme?.accent, "#7dd3fc");
		const on = inkOn(ac);
		const vars = { "--e-bg": bg, "--e-text": tx, "--e-accent": ac, "--e-on": on };
		for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
	};

	/* ---------- Markup helpers ---------- */
	const esc = escapeHtml;

	const icon = (name, extraClass = "") => `<svg class="ic${extraClass ? ` ${extraClass}` : ""}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;

	const safeHttps = (value) => {
		try {
			const url = new URL(String(value ?? ""));
			return url.protocol === "https:" ? url.href : null;
		} catch {
			return null;
		}
	};

	const formatInline = (value, tag = "strong") => {
		const source = String(value ?? "");
		const linkPattern = /\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g;
		const bold = (text) => esc(text).replace(/\*\*([^*]+)\*\*/g, `<${tag}>$1</${tag}>`);
		let output = "";
		let lastIndex = 0;
		let match;
		while ((match = linkPattern.exec(source))) {
			output += bold(source.slice(lastIndex, match.index));
			const href = safeHttps(match[2]);
			const label = esc(match[1]);
			output += href
				? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${label}</a>`
				: label;
			lastIndex = linkPattern.lastIndex;
		}
		output += bold(source.slice(lastIndex));
		return output;
	};

	const renderMarkdown = (value) => {
		const blocks = String(value ?? "").trim().split(/\n{2,}/).map((block) => block.trim()).filter(Boolean);
		return blocks.map((block) => {
			const lines = block.split("\n").map((line) => line.trim());
			if (lines.every((line) => line.startsWith("- "))) {
				return `<ul>${lines.map((line) => `<li>${formatInline(line.slice(2))}</li>`).join("")}</ul>`;
			}
			if (lines.every((line) => line.startsWith("> "))) {
				return `<blockquote>${lines.map((line) => formatInline(line.slice(2))).join("<br>")}</blockquote>`;
			}
			return `<p>${lines.map((line) => formatInline(line)).join("<br>")}</p>`;
		}).join("");
	};

	const hasBanner = (profileData) => Boolean(profileData.banner || profileData.bannerArt);

	const bannerHtml = (profileData) => {
		if (!hasBanner(profileData)) return "";
		return `<div class="ebanner">${profileData.banner
			? `<img class="art" src="${esc(profileData.banner)}" alt="" />`
			: `<div class="art ${esc(profileData.bannerArt)}"></div>`}</div>`;
	};

	const statusTitle = (status) => ({
		online: "Online",
		idle: "Idle",
		dnd: "Do not disturb",
		invisible: "Invisible",
		offline: "Offline"
	})[status] || "Online";

	const avatarHtml = (profileData, small = false) => {
		const initial = profileData.initial || String(profileData.displayName || "?").charAt(0).toUpperCase();
		const content = profileData.avatar
			? `<img src="${esc(profileData.avatar)}" alt="" />`
			: esc(initial);
		const status_icon_by_status_name = { online: "circle", idle: "moon", dnd: "minus-circle", invisible: "circle-dashed" };
		const status_icon_name = status_icon_by_status_name[profileData.status] || "circle";
		const status = profileData.status && profileData.status !== "offline"
			? `<span class="estatus${profileData.status !== "online" ? ` ${esc(profileData.status)}` : ""}" title="${esc(statusTitle(profileData.status))}">${icon(status_icon_name)}</span>`
			: "";
		return `<span class="eavwrap${small ? " sm" : ""}"><span class="eav">${content}</span>${status}</span>`;
	};

	const flowChip = (profileData) => {
		const href = `${location.origin}/user/${encodeURIComponent(profileData.id)}`;
		return `<a class="eflowchip" href="${esc(href)}" target="_blank" rel="noopener noreferrer"><b>FLow</b>${icon("arrow")}</a>`;
	};

	const profileBlock = (profileData, { card = false } = {}) => {
		const tag = card ? "article" : "div";
		const classes = `${card ? "ecard " : ""}eprof-full${hasBanner(profileData) ? "" : " nobanner"}`;
		const roles = Array.isArray(profileData.roles) && profileData.roles.length
			? `<div class="eroles">${profileData.roles.map((role) => `<span class="erole"><i>${esc(role.icon)}</i>${esc(role.label)}</span>`).join("")}</div>`
			: "";
		const bio = profileData.bio ? `<p class="ebio">${formatInline(profileData.bio, "b")}</p>` : "";
		return `<${tag} class="${classes}">
			${bannerHtml(profileData)}
			<div class="eprof-body">
				<div class="eprof-top">
					${avatarHtml(profileData)}
					${flowChip(profileData)}
				</div>
				<div class="eprof-id">
					<div class="nm">${esc(profileData.displayName)}</div>
					<div class="hd">${esc(profileData.handle)}</div>
				</div>
				${roles}
				${bio}
			</div>
		</${tag}>`;
	};

	/* ---------- Contact block ---------- */
	const miniAvatar = (account, extraAttrs = "") => {
		const cls = `eavmini${account.avatarClass ? ` ${account.avatarClass}` : ""}`;
		const content = account.avatar
			? `<img src="${esc(account.avatar)}" alt="" />`
			: account.initial ? esc(account.initial) : icon("user");
		const attrs = extraAttrs ? ` ${extraAttrs.trim()}` : "";
		return `<span class="${cls}"${attrs}>${content}</span>`;
	};

	const replaceUser = (text, profileData) => String(text ?? "").replace(/\{\{USER\}\}/g, profileData.displayName);

	const contactArticle = (profileData, mode, extraClass = "") => {
		const accounts = profileData.accounts?.length ? profileData.accounts : [
			{ id: "none", name: "No account", handle: "Sent without a name", initial: "", avatarClass: "none", lastUsed: true }
		];
		const selected = accounts.find((account) => account.lastUsed) || accounts[0];
		const title = esc(replaceUser(mode === "route" ? profileData.contact.routeTitle : profileData.contact.fullTitle, profileData));
		const description = esc(replaceUser(mode === "route" ? profileData.contact.routeDescription : profileData.contact.fullDescription, profileData));
		const displayName = esc(profileData.displayName);

		const options = accounts.map((account) => `<button class="eopt" type="button" role="option" aria-selected="${account === selected}" data-acc="${esc(account.id)}" data-name="${esc(account.name)}" data-handle="${esc(account.handle)}" data-initial="${esc(account.initial || "")}" data-av="${esc(account.avatarClass || "")}">
				${miniAvatar(account)}
				<span class="eopt-who"><b>${esc(account.name)}</b><span>${esc(account.handle)}</span></span>
				${account === selected ? `<span class="etag">LAST USED</span>` : ""}
				<span class="eopt-check">${icon("check")}</span>
			</button>`).join("");

		const classes = `${extraClass ? `${extraClass} ` : ""}econtact`;
		return `<article class="${classes}" data-contact data-account="${esc(selected.id)}">
			<div class="econtact-head form-head">
				<span class="ekick">CONTACT</span>
				<h3>${title}</h3>
				<p>${description}</p>
			</div>
			<div class="econtact-body">
				<div class="eacct">
					<span class="eacct-flabel">Send as</span>
					<button class="eacct-trigger" type="button" aria-haspopup="listbox" aria-expanded="false">
						${miniAvatar(selected, "data-acc-av")}
						<span class="eacct-who"><b data-acc-name>${esc(selected.name)}</b><span data-acc-handle>${esc(selected.handle)}</span></span>
						<span class="eacct-caret">${icon("caret-down")}</span>
					</button>
					<div class="eacct-menu" role="listbox" aria-label="Send as">${options}</div>
				</div>
				<label class="efield">
					<span class="flabel">Message</span>
					<textarea placeholder="Write your message…" maxlength="1000"></textarea>
					<span class="eerr" data-err>Write a message first.</span>
				</label>
				<div class="econtact-foot">
					<span class="epriv">${icon("lock")}Only ${displayName} reads this.</span>
					<div class="econtact-actions">
						<button class="ebtn ghost" type="button" data-resume>Resume conversation</button>
						<button class="ebtn primary" type="button" data-send>Send message</button>
					</div>
				</div>
			</div>
			<div class="eresume">
				<div class="econtact-head">
					<span class="ekick">RESUME CONVERSATION</span>
					<h3>Enter your follow-up code</h3>
					<p>This conversation is not saved in this browser. Enter the follow-up code you kept to reopen the thread.</p>
				</div>
				<label class="efield">
					<span class="flabel">Follow-up code</span>
					<input class="codeinput" type="text" placeholder="XXXX-XXXX" maxlength="9" autocomplete="off" spellcheck="false" data-code-input aria-label="Follow-up code" />
					<span class="eerr" data-code-err>Enter the code in the XXXX-XXXX format.</span>
				</label>
				<div class="econtact-actions">
					<button class="ebtn ghost" type="button" data-resume-cancel>Back</button>
					<button class="ebtn primary" type="button" data-resume-go>Resume</button>
				</div>
			</div>
			<div class="econtact-head conv-head">
				<span class="ekick">CONVERSATION</span>
				<h3>Your conversation with ${displayName}</h3>
				<p>${displayName}'s reply will appear in this private thread.</p>
			</div>
			<div class="econv" role="log" aria-live="polite">
				<div class="econv-thread" data-thread>
					<div class="emsg" data-first-msg>
						<div class="ebubble" data-thread-msg></div>
						<div class="emsg-who">${miniAvatar(selected, "data-thread-av")}<b data-thread-name>${esc(selected.name)}</b><span class="who-handle" data-thread-handle>${esc(selected.handle)}</span></div>
					</div>
					<div class="esys">
						<span class="esys-label">Follow-up code</span>
						<div class="ecodeline">
							<b data-code>7H2K-9QMD</b>
							<button class="ecopy" type="button" data-copy aria-label="Copy follow-up code">
								${icon("copy", "ico-copy")}
								${icon("check", "ico-check")}
							</button>
						</div>
						<span class="esys-note">Only you can see this. Kept for this session; save it to this browser to come back later.</span>
						<button class="esave" type="button" data-persist aria-pressed="false">${icon("check")}<span>Save to this browser</span></button>
					</div>
					<div class="eaccepted" data-accepted-line hidden>${icon("check")}<span>${displayName} accepted your message</span></div>
				</div>
				<div class="econv-lock" data-lock>
					${icon("lock")}
					<span class="locktext">You can write again once ${displayName} accepts this message.</span>
				</div>
				<div class="ecomposer" data-composer hidden>
					<input type="text" placeholder="Write another message…" data-reply-input aria-label="Write another message" autocomplete="off" />
					<button class="ebtn primary" type="button" data-reply-send>Send</button>
				</div>
			</div>
		</article>`;
	};

	/* ---------- Full page cards ---------- */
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
		if (card.image) {
			return `<img class="art" src="${esc(card.image)}" alt="${esc(card.imageAlt ?? card.title ?? "")}" loading="lazy" decoding="async" />`;
		}
		return `<div class="art ${esc(card.art || "art-dusk")}"></div>`;
	};

	const WAVE_HEIGHTS = [30, 55, 80, 45, 95, 60, 35, 70, 100, 50, 25, 65, 85, 40, 75, 55, 30, 62, 44, 26];
	const formatCounter = (index, total) => `${String(index + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`;

	const renderCarousel = (card) => {
		const slides = Array.isArray(card.slides) ? card.slides : [];
		if (!slides.length) return "";
		const multi = slides.length > 1;
		const slidesHtml = slides.map((slide, index) => {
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
				const cover = slide.image
					? `<img class="art" src="${esc(slide.image)}" alt="${esc(slide.imageAlt ?? slide.title ?? "")}" loading="lazy" decoding="async" />`
					: `<div class="art ${esc(art)}"></div>`;
				const background = slide.image
					? `<img class="art eaudio-bg" src="${esc(slide.image)}" alt="" />`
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
				${slidesHtml}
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
		const videoId = /^[a-zA-Z0-9_-]{11}$/.test(card.videoId || "") ? card.videoId : parseYouTubeId(url);
		return `<article class="ecard eyt" data-yt data-video-id="${esc(videoId)}" data-video-url="${esc(url)}">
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

	const renderCard = (card) => {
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

	/* ---------- Pages ---------- */
	const renderStandardPage = () => `<div class="embed embed-page" data-embed-route="standard">
		<div class="epage">${profileBlock(profile)}</div>
	</div>`;

	const renderContactPage = () => `<div class="embed embed-page econtact-page" data-embed-route="contact">
		<div class="epage">
			<header class="econtact-top">
				${avatarHtml(profile, true)}
				<div class="eid"><div class="nm">${esc(profile.displayName)}</div><div class="hd">${esc(profile.handle)}</div></div>
				${flowChip(profile)}
			</header>
			${contactArticle(profile, "route")}
		</div>
	</div>`;

	const renderFullPage = () => {
		const cards = (Array.isArray(profile.cards) ? profile.cards : []).map(renderCard).filter(Boolean);
		return `<div class="embed" data-embed-route="full">
			<div class="estack">
				${profileBlock(profile, { card: true })}
				${cards.join("")}
				${contactArticle(profile, "full", "ecard")}
			</div>
		</div>`;
	};

	applyTheme(profile.theme);
	if (route === "contact") root.innerHTML = renderContactPage();
	else if (route === "full") root.innerHTML = renderFullPage();
	else root.innerHTML = renderStandardPage();

	/* ---------- Carousels ---------- */
	const initCarousels = () => {
		root.querySelectorAll("[data-carousel]").forEach((carousel) => {
			const slides = [...carousel.querySelectorAll(".eslide")];
			const dots = [...carousel.querySelectorAll(".edots button")];
			const prev = carousel.querySelector("[data-prev]");
			const next = carousel.querySelector("[data-next]");
			const counter = carousel.querySelector("[data-counter]");
			const titleEl = carousel.querySelector("[data-car-title]");
			const subEl = carousel.querySelector("[data-car-sub]");
			let index = Math.max(0, slides.findIndex((slide) => slide.classList.contains("active")));

			const stop = (slide) => {
				slide.classList.remove("playing");
				const time = slide.querySelector(".etime");
				const duration = slide.dataset.duration || "3:42";
				if (time) time.textContent = `0:00 / ${duration}`;
				const audioBtn = slide.querySelector(".eplay");
				if (audioBtn && slide.classList.contains("eaudio")) audioBtn.setAttribute("aria-label", "Play audio");
			};

			const render = () => {
				slides.forEach((slide, i) => {
					if (i !== index) {
						slide.classList.remove("active");
						stop(slide);
					} else slide.classList.add("active");
				});
				dots.forEach((dot, i) => dot.classList.toggle("active", i === index));
				if (prev) prev.disabled = index === 0;
				if (next) next.disabled = index === slides.length - 1;
				if (counter) counter.textContent = formatCounter(index, slides.length);
				const current = slides[index];
				if (titleEl && current?.dataset.title) titleEl.textContent = current.dataset.title;
				if (subEl && current?.dataset.sub) subEl.textContent = current.dataset.sub;
			};

			const go = (n) => {
				if (n < 0 || n >= slides.length || n === index) return;
				index = n;
				render();
			};

			prev?.addEventListener("click", () => go(index - 1));
			next?.addEventListener("click", () => go(index + 1));
			dots.forEach((dot, i) => dot.addEventListener("click", () => go(i)));
			carousel.addEventListener("keydown", (event) => {
				if (event.key === "ArrowLeft") { event.preventDefault(); go(index - 1); }
				if (event.key === "ArrowRight") { event.preventDefault(); go(index + 1); }
			});

			const stage = carousel.querySelector(".estage");
			let touchX = null;
			stage?.addEventListener("touchstart", (event) => {
				touchX = event.touches[0]?.clientX ?? null;
			}, { passive: true });
			stage?.addEventListener("touchend", (event) => {
				if (touchX === null) return;
				const endX = event.changedTouches[0]?.clientX ?? touchX;
				const delta = endX - touchX;
				touchX = null;
				if (Math.abs(delta) < 40) return;
				if (delta < 0) go(index + 1);
				else go(index - 1);
			}, { passive: true });

			carousel.querySelectorAll(".eslide .eplay").forEach((button) => {
				button.addEventListener("click", (event) => {
					event.stopPropagation();
					const slide = button.closest(".eslide");
					const playing = slide.classList.toggle("playing");
					if (slide.classList.contains("eaudio")) {
						button.setAttribute("aria-label", playing ? "Pause audio" : "Play audio");
						const time = slide.querySelector(".etime");
						const duration = slide.dataset.duration || "3:42";
						if (time) time.textContent = playing ? `0:12 / ${duration}` : `0:00 / ${duration}`;
					}
				});
			});
			carousel.querySelectorAll(".eslide.evideo").forEach((slide) => {
				slide.addEventListener("click", (event) => {
					if (event.target.closest(".eplay")) return;
					if (slide.classList.contains("playing")) slide.classList.remove("playing");
				});
			});
			render();
		});
	};

	/* ---------- YouTube facade ---------- */
	const initYoutube = () => {
		root.querySelectorAll("[data-yt]").forEach((yt) => {
			const play = yt.querySelector(".eplay");
			play?.addEventListener("click", (event) => {
				event.stopPropagation();
				const stage = yt.querySelector(".estage");
				if (!stage) return;
				const videoId = yt.dataset.videoId || "";
				const url = yt.dataset.videoUrl || "";
				if (/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
					const iframe = document.createElement("iframe");
					iframe.src = `https://www.youtube-nocookie.com/embed/${videoId}?autoplay=1&rel=0`;
					iframe.title = yt.querySelector(".eytmeta b")?.textContent || "YouTube video";
					iframe.allow = "accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture";
					iframe.allowFullscreen = true;
					iframe.loading = "lazy";
					iframe.referrerPolicy = "strict-origin-when-cross-origin";
					stage.replaceChildren(iframe);
					return;
				}
				if (url) window.open(url, "_blank", "noopener,noreferrer");
			});
		});
	};

	/* ---------- Contact: account picker, send -> conversation, resume ---------- */
	const storageGet = (store, key) => {
		try { return store.getItem(key); } catch { return null; }
	};
	const storageSet = (store, key, value) => {
		try { store.setItem(key, value); } catch { /* storage may be unavailable */ }
	};

	const randomCode = () => {
		const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
		let value = "";
		for (let i = 0; i < 8; i++) value += chars[Math.floor(Math.random() * chars.length)];
		return value.slice(0, 4) + "-" + value.slice(4);
	};

	const initContacts = () => {
		const accountKey = `flow:embed:account:${profile.id}`;
		const codeKey = `flow:followup:${profile.id}`;
		const legacyCodeKey = "flow:followup";
		const sampleMessage = `Hi ${profile.displayName}, I had a question about FLow and embeds.`;

		root.querySelectorAll("[data-contact]").forEach((card) => {
			const acct = card.querySelector(".eacct");
			const trigger = card.querySelector(".eacct-trigger");
			const opts = [...card.querySelectorAll(".eopt")];
			const triggerAv = card.querySelector("[data-acc-av]");
			const triggerName = card.querySelector("[data-acc-name]");
			const triggerHandle = card.querySelector("[data-acc-handle]");
			const textarea = card.querySelector("textarea");
			const err = card.querySelector("[data-err]");
			const send = card.querySelector("[data-send]");
			const resume = card.querySelector("[data-resume]");
			const codeInput = card.querySelector("[data-code-input]");
			const codeErr = card.querySelector("[data-code-err]");
			const resumeGo = card.querySelector("[data-resume-go]");
			const resumeCancel = card.querySelector("[data-resume-cancel]");
			const thread = card.querySelector("[data-thread]");
			const threadMsg = card.querySelector("[data-thread-msg]");
			const threadAv = card.querySelector("[data-thread-av]");
			const threadName = card.querySelector("[data-thread-name]");
			const threadHandle = card.querySelector("[data-thread-handle]");
			const acceptedLine = card.querySelector("[data-accepted-line]");
			const lock = card.querySelector("[data-lock]");
			const composer = card.querySelector("[data-composer]");
			const replyInput = card.querySelector("[data-reply-input]");
			const replySend = card.querySelector("[data-reply-send]");
			const codeEl = card.querySelector("[data-code]");
			const copy = card.querySelector("[data-copy]");
			const persist = card.querySelector("[data-persist]");
			const originalSend = send ? send.textContent : "";
			let sending = false;
			let lastOpt = null;

			const paintAvatar = (el, opt) => {
				if (!el || !opt) return;
				el.className = `eavmini${opt.dataset.av ? ` ${opt.dataset.av}` : ""}`;
				if (opt.dataset.initial) el.textContent = opt.dataset.initial;
				else el.innerHTML = icon("user");
			};
			const selected = () => opts.find((opt) => opt.getAttribute("aria-selected") === "true") || opts[0];
			const syncTrigger = () => {
				const opt = selected();
				if (!opt) return;
				card.dataset.account = opt.dataset.acc;
				paintAvatar(triggerAv, opt);
				if (triggerName) triggerName.textContent = opt.dataset.name;
				if (triggerHandle) triggerHandle.textContent = opt.dataset.handle;
			};
			const setOpen = (open) => {
				acct?.classList.toggle("open", open);
				trigger?.setAttribute("aria-expanded", String(open));
			};
			const markLastUsed = (opt) => {
				opts.forEach((option) => option.querySelector(".etag")?.remove());
				if (!opt) return;
				const tag = document.createElement("span");
				tag.className = "etag";
				tag.textContent = "LAST USED";
				opt.insertBefore(tag, opt.querySelector(".eopt-check"));
			};
			const selectOption = (opt) => {
				opts.forEach((option) => option.setAttribute("aria-selected", String(option === opt)));
				markLastUsed(opt);
				storageSet(sessionStorage, accountKey, opt.dataset.acc);
				syncTrigger();
				setOpen(false);
				trigger?.focus();
			};
			opts.forEach((opt) => opt.addEventListener("click", (event) => {
				event.stopPropagation();
				selectOption(opt);
			}));
			trigger?.addEventListener("click", (event) => {
				event.stopPropagation();
				setOpen(!acct.classList.contains("open"));
			});
			document.addEventListener("click", (event) => {
				if (acct?.classList.contains("open") && !acct.contains(event.target)) setOpen(false);
			});
			card.addEventListener("keydown", (event) => {
				if (event.key === "Escape" && acct?.classList.contains("open")) {
					setOpen(false);
					trigger?.focus();
				}
			});

			const setPersist = (saved) => {
				if (!persist) return;
				persist.classList.toggle("saved", saved);
				persist.setAttribute("aria-pressed", String(saved));
				const label = persist.querySelector("span");
				if (label) label.textContent = saved ? "Saved to this browser" : "Save to this browser";
			};
			const clearExtras = () => thread?.querySelectorAll(".emsg.extra").forEach((message) => message.remove());
			const setAccepted = (accepted) => {
				card.classList.toggle("accepted", accepted);
				if (acceptedLine) acceptedLine.hidden = !accepted;
				if (lock) lock.hidden = accepted;
				if (composer) composer.hidden = !accepted;
			};
			const fillThread = (text, opt, code, { saved = false } = {}) => {
				lastOpt = opt;
				clearExtras();
				setAccepted(false);
				if (threadMsg) threadMsg.textContent = text;
				paintAvatar(threadAv, opt);
				if (threadName) threadName.textContent = opt.dataset.name;
				if (threadHandle) threadHandle.textContent = opt.dataset.handle;
				if (codeEl) codeEl.textContent = code;
				if (replyInput) replyInput.value = "";
				copy?.classList.remove("copied");
				copy?.setAttribute("aria-label", "Copy follow-up code");
				setPersist(saved);
				card.classList.remove("resuming");
				card.classList.add("sent");
				card.dataset.threadCode = code;
				if (thread) thread.scrollTop = 0;
				storageSet(sessionStorage, codeKey, code);
			};
			const appendReply = () => {
				const text = replyInput ? replyInput.value.trim() : "";
				if (!text || !lastOpt) return;
				const message = document.createElement("div");
				message.className = "emsg extra";
				const bubble = document.createElement("div");
				bubble.className = "ebubble";
				bubble.textContent = text;
				const who = document.createElement("div");
				who.className = "emsg-who";
				const av = document.createElement("span");
				paintAvatar(av, lastOpt);
				const name = document.createElement("b");
				name.textContent = lastOpt.dataset.name;
				const handle = document.createElement("span");
				handle.className = "who-handle";
				handle.textContent = lastOpt.dataset.handle;
				who.append(av, name, handle);
				message.append(bubble, who);
				thread?.appendChild(message);
				if (replyInput) replyInput.value = "";
				if (thread) thread.scrollTop = thread.scrollHeight;
				replyInput?.focus();
			};
			replySend?.addEventListener("click", (event) => {
				event.stopPropagation();
				appendReply();
			});
			replyInput?.addEventListener("keydown", (event) => {
				if (event.key === "Enter") {
					event.preventDefault();
					appendReply();
				}
			});

			textarea?.addEventListener("input", () => {
				textarea.removeAttribute("aria-invalid");
				err?.classList.remove("show");
			});
			send?.addEventListener("click", () => {
				if (sending) return;
				const text = textarea ? textarea.value.trim() : "";
				if (!text) {
					textarea?.setAttribute("aria-invalid", "true");
					err?.classList.add("show");
					textarea?.focus();
					return;
				}
				sending = true;
				send.disabled = true;
				send.textContent = "Sending…";
				const opt = selected();
				setTimeout(() => {
					sending = false;
					send.disabled = false;
					send.textContent = originalSend;
					fillThread(text, opt, randomCode());
					textarea.value = "";
				}, 650);
			});

			const savedCode = () => {
				const value = storageGet(localStorage, codeKey) || storageGet(localStorage, legacyCodeKey) || "";
				return /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(value) ? value : "";
			};
			const openResume = () => {
				card.classList.remove("sent");
				card.classList.add("resuming");
				delete card.dataset.threadCode;
				clearExtras();
				setAccepted(false);
				if (codeInput) { codeInput.value = ""; codeInput.removeAttribute("aria-invalid"); }
				codeErr?.classList.remove("show");
				setOpen(false);
				codeInput?.focus();
			};
			const closeResume = () => {
				card.classList.remove("resuming");
				if (codeInput) codeInput.removeAttribute("aria-invalid");
				codeErr?.classList.remove("show");
				trigger?.focus();
			};
			const submitResume = () => {
				if (!codeInput) return;
				const code = codeInput.value.trim().toUpperCase();
				if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
					codeInput.setAttribute("aria-invalid", "true");
					codeErr?.classList.add("show");
					codeInput.focus();
					return;
				}
				card.classList.remove("resuming");
				fillThread(sampleMessage, selected(), code);
			};
			codeInput?.addEventListener("input", () => {
				const raw = codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
				codeInput.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
				codeInput.removeAttribute("aria-invalid");
				codeErr?.classList.remove("show");
			});
			codeInput?.addEventListener("keydown", (event) => {
				if (event.key === "Enter") { event.preventDefault(); submitResume(); }
				if (event.key === "Escape") { event.preventDefault(); closeResume(); }
			});
			resumeGo?.addEventListener("click", (event) => { event.stopPropagation(); submitResume(); });
			resumeCancel?.addEventListener("click", (event) => { event.stopPropagation(); closeResume(); });
			resume?.addEventListener("click", () => {
				const saved = savedCode();
				if (saved) fillThread(sampleMessage, selected(), saved, { saved: true });
				else openResume();
			});

			const storedAccount = storageGet(sessionStorage, accountKey);
			const initialOpt = opts.find((opt) => opt.dataset.acc === storedAccount) || selected() || opts[0];
			if (initialOpt) {
				opts.forEach((opt) => opt.setAttribute("aria-selected", String(opt === initialOpt)));
				markLastUsed(initialOpt);
			}
			syncTrigger();
		});
	};

	/* ---------- Copy code + save to browser ---------- */
	const initCodeActions = () => {
		const codeKey = `flow:followup:${profile.id}`;
		root.querySelectorAll("[data-copy]").forEach((button) => {
			let timer;
			button.addEventListener("click", async (event) => {
				event.stopPropagation();
				const card = button.closest(".econtact");
				const code = card?.querySelector(".ecodeline b")?.textContent.trim() || "";
				try { await navigator.clipboard.writeText(code); } catch { /* clipboard may be unavailable */ }
				button.classList.add("copied");
				button.setAttribute("aria-label", "Copied");
				clearTimeout(timer);
				timer = setTimeout(() => {
					button.classList.remove("copied");
					button.setAttribute("aria-label", "Copy follow-up code");
				}, 1600);
			});
		});
		root.querySelectorAll("[data-persist]").forEach((button) => {
			button.addEventListener("click", (event) => {
				event.stopPropagation();
				const card = button.closest(".econtact");
				const code = card?.querySelector(".ecodeline b")?.textContent.trim() || "";
				storageSet(localStorage, codeKey, code);
				button.classList.add("saved");
				button.setAttribute("aria-pressed", "true");
				const label = button.querySelector("span");
				if (label) label.textContent = "Saved to this browser";
			});
		});
	};

	initCarousels();
	initYoutube();
	initContacts();
	initCodeActions();
	notifyFullHeight(profile.id);
})();
