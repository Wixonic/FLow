const matchesAscii = (bytes, offset, text) => {
	if (offset < 0 || offset + text.length > bytes.length) return false;
	for (let index = 0; index < text.length; index += 1) {
		if (bytes[offset + index] !== text.charCodeAt(index)) return false;
	}
	return true;
};

const hasRiffChunk = (bytes, chunk_id) => {
	let offset = 12;
	while (offset + 8 <= bytes.length) {
		if (matchesAscii(bytes, offset, chunk_id)) return true;
		const size = (bytes[offset + 4] | (bytes[offset + 5] << 8) | (bytes[offset + 6] << 16) | (bytes[offset + 7] << 24)) >>> 0;
		offset += 8 + size + (size & 1);
	}
	return false;
};

const hasPngChunk = (bytes, chunk_id) => {
	let offset = 8;
	while (offset + 12 <= bytes.length) {
		if (matchesAscii(bytes, offset + 4, chunk_id)) return true;
		const length = ((bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3]) >>> 0;
		offset += 12 + length;
	}
	return false;
};

// Only animated raster images need a first-frame still: static PNG/WebP
// and static GIFs keep their normal single-source rendering.
export const isAnimatedImageBytes = (input, content_type = "") => {
	const bytes = input instanceof Uint8Array ? input : new Uint8Array(input ?? []);
	const mime = String(content_type ?? "").split(";")[0].trim().toLowerCase();
	if (mime === "image/gif") {
		if (!(matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a"))) return false;
		let graphics_controls = 0;
		for (let offset = 0; offset + 2 < bytes.length; offset += 1) {
			if (bytes[offset] === 0x21 && bytes[offset + 1] === 0xf9 && bytes[offset + 2] === 0x04) {
				graphics_controls += 1;
				if (graphics_controls > 1) return true;
			}
		}
		return false;
	}
	if (mime === "image/webp") {
		if (!(matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP"))) return false;
		return hasRiffChunk(bytes, "ANIM");
	}
	if (mime === "image/png" || mime === "image/apng") {
		if (!matchesAscii(bytes, 0, "\x89PNG\r\n\x1a\n")) return false;
		return hasPngChunk(bytes, "acTL");
	}
	return false;
};
