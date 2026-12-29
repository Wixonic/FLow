import { configuration } from "../shared/configuration.js";
import { fetchPublicProfile, renderPublicProfileCard } from "../shared/public-profile.js";

import { escapeHtml as esc } from "../shared/markup.js";
import { applyTheme } from "./embed-theme.js";
import { avatarHtml, flowChip, profileBlock } from "./embed-profile.js";
import { contactArticle } from "./embed-contact-markup.js";
import { renderCard } from "./embed-cards.js";
import { initCarousels, initYoutube } from "./embed-media.js";
import { bindContactCards } from "./embed-contact.js";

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
	const notifyFullHeight = (profile_id) => {
		if (route !== "full" || window.parent === window) return;
		let target_origin = "*";
		try {
			const referrer_origin = document.referrer ? new URL(document.referrer).origin : null;
			if (referrer_origin && referrer_origin !== "null") target_origin = referrer_origin;
		} catch {
			// Keep the wildcard origin when the referrer is not a usable URL.
		}
		const notify = () => {
			const embed = root.querySelector(".embed");
			const height = Math.ceil((embed || root).getBoundingClientRect().height);
			window.parent.postMessage({
				type: "flow:embed:resize",
				id: profile_id,
				route: "full",
				height
			}, target_origin);
		};
		new ResizeObserver(notify).observe(document.body);
		notify();
	};

	// Production shows real data only: the cards and the contact form below have no backend yet.
	if (!configuration.development) {
		const public_profile = await fetchPublicProfile(id).catch(() => null);
		const content = public_profile
			? renderPublicProfileCard(public_profile, { messageButton: true })
			: `<p class="eunavailable">This profile isn’t available.</p>`;
		root.innerHTML = route === "full"
			? `<div class="embed" data-embed-route="full"><div class="estack">${content}</div></div>`
			: `<div class="embed embed-page" data-embed-route="${route}"><div class="epage">${content}</div></div>`;
		if (public_profile) document.title = `${public_profile.displayName || public_profile.handle} • FLow`;
		notifyFullHeight(id);
		return;
	}

	const { getProfile: get_profile } = await import("./data.js");
	const profile = get_profile(id);
	document.title = `${profile.displayName} • FLow`;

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

	initCarousels(root);
	initYoutube(root);
	bindContactCards(root, profile);
	notifyFullHeight(profile.id);
})();
