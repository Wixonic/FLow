// Demo showcase data for the embed pages, loaded in development only: it mirrors
// the validated mockup until a public profile and contact API exists.

const FLOW_FAVICON = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAMAAABEpIrGAAAAmVBMVEUAAAAFBQUBAQECAgJtbW3///8GBgb5+vklJiUlJSUcHBz7+/v39/b39/eAgIADAwMEBATOzs6pqakHBwfKyso2NjYKCgonKCdTU1Oamprv8O9NTU17fHt8fHuDg4K3uLcLCwsICAhhYWG3t7eDg4MRERAQERA/Pz9yc3IuLi4JCQlXV1cNDQ2Jiolubm6+v76urq4iIiI7Ozsu62p/AAABEElEQVQ4y82SR2LCMBBFnzV8k0CCAYFpKZgUer3/4bIgIrKdAzCrKU/TNHAvkri6zyWxZTXCWWw0wMpxg0Z45EAiLRGWIoH7A8qEpagKxMQ1XgbiKtf8VQCJxAAsCXYMNB+QMAMzJB6btR7Uaj+ROpfy3G5J9SYlqUOW0QlWAOjSC74+9IPeo/s7lWegIfloPJlqNtN0Mh7lDDXAl1ZpAHp51XXTUQXwvOmdecFC3mtBMedDn7cEgEf6Ig/z53xLcZyEpQQrrWGtFUhLSvewQdoiURRIbCU2le/fSXsdSFMO2ku76oFsOEoigwxJx0oCcIZ0woPnJP1zg8b5EvTLuVoAILstxkH23+3bzZsZdyU/rG8N3btPsKQAAAAASUVORK5CYII=";

export const DEMO_PROFILE = {
	id: "wixonic",
	displayName: "Wixonic",
	handle: "@wixonic:flow.wixonic.fr",
	initial: "W",
	avatar: null,
	status: "online",
	banner: null,
	bannerArt: "art-banner",
	theme: {
		bg: "#050506",
		text: "#ffffff",
		accent: "#7dd3fc"
	},
	roles: [
		{ icon: "</>", label: "Developer" },
		{ icon: "◆", label: "Administrator" }
	],
	bio: "I build **FLow**, a Matrix homeserver with exclusive features: profiles, FIFO files, embeds and a dedicated assistant. [flow.wixonic.fr](https://flow.wixonic.fr)",
	accounts: [
		{ id: "wixonic", name: "Wixonic", handle: "@wixonic:flow.wixonic.fr", initial: "W", avatarClass: "", lastUsed: true },
		{ id: "maya", name: "Maya", handle: "@maya:flow.wixonic.fr", initial: "M", avatarClass: "maya" },
		{ id: "none", name: "No account", handle: "Sent without a name", initial: "", avatarClass: "none" }
	],
	contact: {
		routeTitle: "Send {{USER}} a message",
		routeDescription: "Ask anything, share a link, or say hello. Pick the account you send from, or none to stay unnamed.",
		fullTitle: "Send a message",
		fullDescription: "Found a bug, want to say hi, or share a project? This goes straight to {{USER}}."
	},
	cards: [
		{
			type: "note",
			title: "About this space",
			body: "FLow is a self-hosted Matrix ecosystem: a homeserver, a web and desktop client, and a Discord bridge. Everything here is made in the open, on one machine, with a lot of care for small details.\n\n- Matrix homeserver, federation and E2EE\n- FLow Web, desktop app and Discord bridge\n- Studio notes, photos and occasional music\n\n> “Make it work, then make it quiet.”"
		},
		{
			type: "carousel",
			slides: [
				{ type: "photo", title: "Tide line", sub: "Personal work • 2026", art: "art-teal" },
				{ type: "video", title: "Studio cut", sub: "Studio week • 2:14", art: "art-arch", duration: "2:14" },
				{
					type: "audio",
					title: "Night Drive",
					sub: "Wixonic • 3:42",
					art: "art-cover1",
					audioTitle: "Night Drive",
					audioArtist: "Wixonic • Single",
					duration: "3:42"
				}
			]
		},
		{
			type: "image",
			title: "Late print",
			subtitle: "Personal work • 2026",
			art: "art-rose",
			image: null,
			imageAlt: "Late print",
			href: "https://wixonic.fr/"
		},
		{
			type: "youtube",
			title: "Building FLow • devlog 04",
			sub: "Wixonic • 4.2K views",
			art: "art-night",
			duration: "4:12",
			videoId: "M7lc1UVf-VE",
			url: "https://www.youtube.com/watch?v=M7lc1UVf-VE"
		},
		{
			type: "links",
			items: [
				{ label: "Website", subtitle: "flow.wixonic.fr", url: "https://flow.wixonic.fr", favicon: FLOW_FAVICON },
				{ label: "YouTube", subtitle: "Devlogs and studio notes", url: "https://www.youtube.com/@Wixonic" },
				{ label: "GitHub", subtitle: "github.com/Wixonic/FLow", url: "https://github.com/Wixonic/FLow" },
				{ label: "Twitch", subtitle: "Live coding and studio sessions", url: "https://www.twitch.tv/Wixonic" },
				{ label: "Instagram", subtitle: "Film photography and studio life", url: "https://www.instagram.com/Wixonic" }
			]
		}
	]
};

export const getProfile = (rawId) => {
	const id = String(rawId ?? "").trim().replace(/[^a-zA-Z0-9._=-]/g, "").slice(0, 64);
	if (!id || id === DEMO_PROFILE.id) return DEMO_PROFILE;

	const displayName = id.charAt(0).toUpperCase() + id.slice(1);
	const handle = `@${id}:flow.wixonic.fr`;
	const accounts = DEMO_PROFILE.accounts.map((account) => account.id === DEMO_PROFILE.id
		? { ...account, id, name: displayName, handle, initial: displayName.charAt(0).toUpperCase() }
		: account);

	return {
		...DEMO_PROFILE,
		id,
		displayName,
		handle,
		initial: displayName.charAt(0).toUpperCase(),
		accounts
	};
};
