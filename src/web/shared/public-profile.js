// Public FLow profile: the FLow ID record and the card that presents it.

import { configuration } from "./configuration.js";
import { escapeHtml, formatInline } from "./markup.js";

export const HANDLE_PATTERN = /^[a-z][a-z0-9_]{2,29}$/;

// Resolves to null when the profile does not exist or is not public.
export const fetchPublicProfile = async (rawHandle) => {
	const handle = String(rawHandle ?? "").trim().toLowerCase();
	if (!HANDLE_PATTERN.test(handle)) return null;

	const response = await fetch(new URL(`/api/public/users/${handle}`, configuration.identityApiUrl));
	if (response.status === 404) return null;
	if (!response.ok) throw new Error(`Public profile request failed: ${response.status}`);

	return (await response.json())?.profile ?? null;
};

export const renderPublicProfileCard = ({ handle, displayName, bio }, { arrowSymbol = "i-arrow", serverName = configuration.serverName, messageButton = false } = {}) => {
	const name = String(displayName || handle || "");
	const userId = `@${handle}:${serverName}`;
	const arrow = `<svg class="ic" aria-hidden="true"><use href="#${arrowSymbol}"/></svg>`;
	const external = "target=\"_blank\" rel=\"noopener noreferrer\"";

	return `<article class="ecard eprof-full">
		<div class="ebanner"><div class="art art-banner"></div></div>
		<div class="eprof-body">
			<div class="eprof-top">
				<span class="eavwrap"><span class="eav">${escapeHtml(name.trim().charAt(0).toUpperCase() || "?")}</span></span>
				<a class="eflowchip" href="${configuration.webUrl}/user/${encodeURIComponent(handle)}" ${external}><b>FLow</b>${arrow}</a>
			</div>
			<div class="eprof-id">
				<div class="nm">${escapeHtml(name)}</div>
				<div class="hd">${escapeHtml(userId)}</div>
			</div>
			${bio ? `<p class="ebio">${formatInline(bio)}</p>` : ""}
			${messageButton ? `<a class="ebtn primary ematrix" href="https://matrix.to/#/${encodeURIComponent(userId)}" ${external}>Write via Matrix ${arrow}</a>` : ""}
		</div>
	</article>`;
};
