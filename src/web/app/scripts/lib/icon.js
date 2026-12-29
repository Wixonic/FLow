export class IconCollection extends Map {
	async fetch(name) {
		try {
			const response = await fetch(`/app/assets/icon/${name}.svg`, { cache: "no-cache" });
			if (!response.ok) return "";
			// Hosts with SPA fallbacks answer missing files with index.html (200): never inject that markup as an icon.
			if (!(response.headers.get("content-type") ?? "").includes("image/svg+xml")) return "";
			return await response.text();
		} catch (error) {
			console.error(`Failed to fetch icon: ${name}`, error);
			return "";
		}
	}

	async get(name) {
		if (!this.has(name)) this.set(name, this.fetch(name));
		return await super.get(name);
	}
}

export const icons = new IconCollection();

export const getIcon = async (name) => await icons.get(name);

// Tracks the requested icon name per node so stale async fetches cannot overwrite newer state.
const icon_requests = new WeakMap();

export const applyIcon = (target_element, icon_name, fallback = "") => {
	if (!target_element) return Promise.resolve();
	const request = {};
	icon_requests.set(target_element, request);
	if (fallback || !icon_name) target_element.textContent = fallback;
	if (!icon_name) return Promise.resolve();
	return getIcon(icon_name).then((svg_markup) => {
		if (icon_requests.get(target_element) !== request) return;
		if (svg_markup) target_element.innerHTML = svg_markup;
		else target_element.textContent = fallback;
	});
};
