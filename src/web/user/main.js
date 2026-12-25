import { fetchPublicProfile, renderPublicProfileCard } from "../shared/public-profile.js";

const root = document.getElementById("public-root");

const render404 = () => {
	document.title = "FLow";
	if (!root) return;
	root.innerHTML = `<div class="p404">
		<div class="code">404</div>
		<h2>This page isn’t available.</h2>
		<p>The link may be wrong, or this profile isn’t public.</p>
	</div>`;
};

const renderProfile = (profile) => {
	document.title = `${profile.displayName || profile.handle} • FLow`;
	if (!root) return;
	root.innerHTML = `<div class="embed" data-embed-route="full">
		<div class="estack">${renderPublicProfileCard(profile, { messageButton: true })}</div>
	</div>`;
};

const handleFromLocation = () => {
	const path = location.pathname.replace(/\/+$/, "");
	if (path.startsWith("/user/")) {
		const raw = path.slice("/user/".length).split("/")[0] ?? "";
		try {
			return decodeURIComponent(raw).trim().toLowerCase();
		} catch {
			return "";
		}
	}
	return (new URLSearchParams(location.search).get("handle") ?? "").trim().toLowerCase();
};

const boot = async () => {
	const profile = await fetchPublicProfile(handleFromLocation()).catch(() => null);
	if (profile) renderProfile(profile);
	else render404();
};

void boot();
