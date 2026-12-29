import { element } from "../../../../scripts/lib/element.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { store } from "../../../../scripts/matrix/store.js";
import { renderFormattedInto } from "../../../../scripts/lib/formatting.js";
import { renderLinkEmbeds } from "../../../../scripts/lib/link-embeds.js";
import { renderAudioAttachment, renderVideoAttachment } from "./message-media.js";
import { formatSize, resolveMxcHttp, triggerDownload } from "./message-media-source.js";

export const mutedLine = (text) => element("span", "muted", text);

export const appendAttachment = (content, message) => {
	if (!message.file) return false;
	if (message.msgtype === "m.file") {
		const download_url = resolveMxcHttp(message.file.mxcUrl);
		const extension = ((message.file.name.split(".").pop() ?? "FILE").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4)) || "FILE";
		const card = element("div", "file-card");
		const main = element("div", "file-card-main");
		const name_line = element("div", "file-card-name");
		name_line.append(element("span", "file-card-filename", message.file.name));
		const size_text = formatSize(message.file.sizeBytes);
		if (size_text) name_line.append(element("span", "file-card-size", size_text));
		main.append(name_line, element("div", "file-card-meta", message.authorId ?? ""));
		const foot = element("div", "file-card-foot");
		const encrypted_file = message.file.encryptedFile ?? null;
		const resolveFileBytes = async () => {
			const record = await mediaCache.resolveBytes({
				mxcUrl: message.file.mxcUrl,
				fetchUrl: download_url,
				kind: "original",
				encryptedFile: encrypted_file,
				contentType: message.file.mimetype ?? undefined,
				context: "original-open"
			});
			if (!record) throw new Error("media unavailable");
			return record.bytes;
		};
		if (download_url) {
			const download = element("button", "file-card-download", "Download");
			download.type = "button";
			download.addEventListener("click", async () => {
				if (download.disabled) return;
				download.disabled = true;
				download.textContent = "Downloading…";
				try {
					const bytes = await resolveFileBytes();
					const url = URL.createObjectURL(new Blob([bytes], { type: message.file.mimetype ?? undefined }));
					triggerDownload(url, message.file.name);
					setTimeout(() => URL.revokeObjectURL(url), 4000);
					download.textContent = "Download";
				} catch {
					download.textContent = "Retry";
				} finally {
					download.disabled = false;
				}
			});
			foot.append(download);
			const copyButton = (label, produce) => {
				const button = element("button", "file-card-copy", label);
				button.type = "button";
				button.addEventListener("click", async () => {
					try {
						await navigator.clipboard.writeText(await produce());
						button.textContent = "Copied";
						setTimeout(() => { button.textContent = label; }, 1500);
					} catch { /* clipboard unavailable */ }
				});
				return button;
			};
			foot.append(copyButton("Copy link", async () => download_url));
			foot.append(copyButton("Copy SHA-256", async () => {
				const bytes = await resolveFileBytes();
				const hash = await crypto.subtle.digest("SHA-256", bytes);
				return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
			}));
		}
		card.append(element("span", "file-card-icon", extension), main, foot);
		content.append(card);
	} else if (message.msgtype === "m.image") {
		const client = store.client;
		const encrypted_file = message.file.encryptedFile ?? null;
		const thumbnail_url = encrypted_file
			? resolveMxcHttp(message.file.mxcUrl)
			: resolveMxcHttp(message.file.mxcUrl, { width: 640, height: 480, method: "scale" });
		const image_descriptor = encrypted_file
			? { mxcUrl: message.file.mxcUrl, kind: "original", encryptedFile: encrypted_file, contentType: message.file.mimetype ?? undefined }
			: { mxcUrl: message.file.mxcUrl, kind: "thumbnail", width: 640, height: 480, method: "scale" };

		if (thumbnail_url) {
			const frame = element("div", "message-image-frame");
			if (message.file.width && message.file.height) {
				const scale = Math.min(1, 440 / message.file.width, 340 / message.file.height);
				frame.classList.add("sized");
				frame.style.width = `${Math.round(message.file.width * scale)}px`;
				frame.style.aspectRatio = `${message.file.width} / ${message.file.height}`;
			}
			const img = element("img", "message-image");
			img.alt = message.file.name;
			img.loading = "lazy";
			img.title = "Click to load the original (cached after first view)";
			const showRetry = () => {
				frame.classList.remove("sized");
				frame.style.width = "";
				frame.style.aspectRatio = "";
				const stub = element("button", "message-image-failed", "Image could not be loaded - Retry");
				stub.type = "button";
				stub.addEventListener("click", () => {
					stub.replaceWith(img);
					void mediaCache.bindAnimatedImage(img, thumbnail_url, image_descriptor, { kind: "gif", hoverContext: ".message" });
				});
				img.replaceWith(stub);
			};
			img.addEventListener("error", showRetry);
			void mediaCache.bindAnimatedImage(img, thumbnail_url, image_descriptor, { kind: "gif", hoverContext: ".message" });

			const openViewer = async () => {
				const viewer = element("div", "image-viewer");
				const stage = element("div", "image-viewer-stage");
				const full = element("img", "image-viewer-img");
				full.alt = message.file.name;
				full.src = img.src;
				stage.append(full);
				const toolbar = element("div", "image-viewer-toolbar");
				const download = element("a", "image-viewer-download unlink", "Download");
				download.download = message.file.name;
				download.href = img.src;
				const close_button = element("button", "image-viewer-close", "×");
				close_button.type = "button";
				close_button.setAttribute("aria-label", "Close");
				toolbar.append(download, close_button);
				viewer.append(stage, toolbar);
				const onKey = (view_event) => {
					if (view_event.key === "Escape") closeViewer();
				};
				const closeViewer = () => {
					viewer.remove();
					document.removeEventListener("keydown", onKey);
				};
				viewer.addEventListener("click", (view_event) => {
					if (view_event.target === viewer || view_event.target === stage) closeViewer();
				});
				close_button.addEventListener("click", closeViewer);
				stage.addEventListener("click", () => viewer.classList.toggle("zoomed"));
				document.addEventListener("keydown", onKey);
				(document.querySelector(".flow-app") ?? document.body).append(viewer);
				if (client) {
					try {
						const original_url = resolveMxcHttp(message.file.mxcUrl);
						const url = await mediaCache.getObjectUrl({ mxcUrl: message.file.mxcUrl, fetchUrl: original_url, context: "original-open", kind: "original", encryptedFile: encrypted_file, contentType: message.file.mimetype ?? undefined });
						if (url && viewer.isConnected) {
							full.src = url;
							download.href = url;
						}
					} catch { /* keep showing the thumbnail */ }
				}
			};
			img.addEventListener("click", () => { void openViewer(); });
			frame.append(img);

			if (message.file.mimetype === "image/gif") {
				frame.append(element("span", "media-corner-badge", "GIF"));
			} else if (encrypted_file) {
				frame.append(element("span", "media-corner-badge", "E2EE"));
			}
			content.append(frame);
		} else {
			content.append(mutedLine("Image unavailable"));
		}
	} else if (message.msgtype === "m.video") {
		content.append(renderVideoAttachment(message));
	} else if (message.msgtype === "m.audio") {
		content.append(renderAudioAttachment(message));
	} else {
		return false;
	}
	if (message.text && message.text.trim() !== message.file.name.trim()) {
		const text_el = element("div", "media-caption");
		renderFormattedInto(text_el, { text: message.text, format: message.format, formattedBody: message.formattedBody });
		content.append(text_el);
		const embeds = renderLinkEmbeds(message.text, { formattedBody: message.formattedBody });
		if (embeds) content.append(embeds);
	}
	return true;
};
