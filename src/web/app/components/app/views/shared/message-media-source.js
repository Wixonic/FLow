import { store } from "../../../../scripts/matrix/store.js";
import { versionedThumbnailUrl } from "../../../../scripts/matrix/mapping.js";

export const resolveMxcHttp = (mxc_url, thumb) => {
	try {
		if (!store.client?.mxcUrlToHttp || !mxc_url) return null;
		if (thumb) {
			return versionedThumbnailUrl(store.client.mxcUrlToHttp(mxc_url, thumb.width, thumb.height, thumb.method ?? "scale", false, false, true) ?? null);
		}
		return store.client.mxcUrlToHttp(mxc_url, undefined, undefined, undefined, false, false, true) ?? null;
	} catch {
		return null;
	}
};

export const triggerDownload = (url, filename) => {
	const link = document.createElement("a");
	link.href = url;
	link.download = filename || "download";
	link.click();
};

export const formatSize = (bytes) => {
	if (!Number.isFinite(bytes) || bytes === null) return "";
	if (bytes < 1024) return `${bytes} B`;
	const units = ["KB", "MB", "GB"];
	let value = bytes;
	let unit = "B";
	for (const next of units) {
		value /= 1024;
		unit = next;
		if (value < 1024) break;
	}
	return `${value.toFixed(1)} ${unit}`;
};
