import { element } from "../../../../scripts/lib/element.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";
import { mediaCache } from "../../../../scripts/lib/media-cache.js";
import { registerAnimatedMedia } from "../../../../scripts/lib/animation-policy.js";
import { formatSize, resolveMxcHttp, triggerDownload } from "./message-media-source.js";

const formatDuration = (seconds) => {
	if (!Number.isFinite(seconds) || seconds < 0) return "0:00";
	const total = Math.floor(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
	return `${m}:${String(s).padStart(2, "0")}`;
};

export const renderVideoAttachment = (message) => {
	const file = message.file;
	const encrypted = file.encryptedFile ?? null;
	const container = element("div", "media-video-card");

	if (file.width && file.height) {
		const scale = Math.min(1, 440 / file.width, 320 / file.height);
		container.style.width = `${Math.round(file.width * scale)}px`;
		container.style.aspectRatio = `${file.width} / ${file.height}`;
	}

	const stage = element("div", "media-video-stage");
	const thumb_mxc = file.thumbnailUrl || (!encrypted ? file.mxcUrl : null);
	const thumb_encrypted = file.thumbnailUrl ? file.thumbnailEncryptedFile : null;
	const thumb_url = thumb_mxc
		? (thumb_encrypted ? resolveMxcHttp(thumb_mxc) : resolveMxcHttp(thumb_mxc, { width: 640, height: 360, method: "scale" }))
		: null;

	if (thumb_url) {
		const poster = element("img", "media-video-poster");
		poster.alt = file.name;
		poster.loading = "lazy";
		poster.addEventListener("error", () => poster.remove());
		const descriptor = thumb_encrypted
			? { mxcUrl: thumb_mxc, kind: "original", encryptedFile: thumb_encrypted, contentType: file.thumbnailMimetype ?? undefined }
			: { mxcUrl: thumb_mxc, kind: "thumbnail", width: 640, height: 360, method: "scale" };
		void mediaCache.bindImage(poster, thumb_url, descriptor);
		stage.append(poster);
	}

	const play_btn = element("button", "media-play-btn");
	play_btn.type = "button";
	play_btn.setAttribute("aria-label", `Play ${file.name}`);
	void applyIcon(play_btn, "play", "Play");
	stage.append(play_btn);

	if (file.durationMs != null) {
		stage.append(element("span", "media-duration-badge", formatDuration(file.durationMs / 1000)));
	}
	if (file.gifv) {
		stage.append(element("span", "media-corner-badge", "GIF"));
	}
	if (encrypted) {
		stage.append(element("span", "media-corner-badge", "E2EE"));
	}

	let gif_video = null;
	let gif_video_user_paused = false;

	const loadAndPlay = async (as_gif = false) => {
		if (play_btn.disabled) return;
		play_btn.disabled = true;
		const original_url = resolveMxcHttp(file.mxcUrl);
		if (!original_url) {
			play_btn.disabled = false;
			return;
		}
		try {
			const object_url = await mediaCache.getObjectUrl({
				mxcUrl: file.mxcUrl,
				fetchUrl: original_url,
				context: "original-open",
				kind: "original",
				encryptedFile: encrypted,
				contentType: file.mimetype ?? undefined
			});
			if (!object_url) throw new Error("video unavailable");
			const video = document.createElement("video");
			video.className = "media-video-player";
			video.src = object_url;
			video.controls = !as_gif;
			video.autoplay = true;
			video.playsInline = true;
			if (as_gif) {
				// Discord gifv relay: plays like a GIF (muted, looping, no
				// controls) under the animation policy; clicking toggles
				// pause, and that pause holds across policy evaluations
				// until the user clicks play again.
				video.muted = true;
				video.loop = true;
				gif_video = video;
				video.addEventListener("click", () => {
					if (video.paused) {
						gif_video_user_paused = false;
						void video.play().catch(() => {});
					} else {
						gif_video_user_paused = true;
						video.pause();
					}
				});
			}
			stage.replaceChildren(video);

			const foot = element("div", "media-video-foot");
			const meta = element("span", "media-video-name", file.name);
			const size = formatSize(file.sizeBytes);
			if (size) meta.textContent = `${file.name} - ${size}`;
			const dl = element("button", "media-icon-btn");
			dl.type = "button";
			dl.title = "Download";
			dl.setAttribute("aria-label", "Download video");
			void applyIcon(dl, "arrow-circle-down", "↓");
			dl.addEventListener("click", () => triggerDownload(object_url, file.name));
			foot.append(meta, dl);
			container.append(foot);
		} catch {
			play_btn.disabled = false;
			play_btn.title = "Retry loading video";
		}
	};

	play_btn.addEventListener("click", () => { void loadAndPlay(); });
	if (file.gifv) {
		// gifv follows the GIF policy: animates while the window is
		// active, and only on message hover under reduced motion.
		registerAnimatedMedia(stage, {
			kind: "gif",
			hoverContext: ".message",
			onAnimate: (animate) => {
				if (!animate) {
					gif_video?.pause();
					return;
				}
				if (gif_video_user_paused) return;
				if (gif_video) void gif_video.play().catch(() => {});
				else void loadAndPlay(true);
			}
		});
	}
	container.append(stage);
	return container;
};

export const renderAudioAttachment = (message) => {
	const file = message.file;
	const encrypted = file.encryptedFile ?? null;
	const card = element("div", "media-audio-card");

	const play_btn = element("button", "media-audio-play");
	play_btn.type = "button";
	play_btn.setAttribute("aria-label", `Play ${file.name}`);
	void applyIcon(play_btn, "play", "Play");

	const center = element("div", "media-audio-center");
	center.append(element("div", "media-audio-title", file.name));
	const bar_wrap = element("div", "media-audio-bar");
	bar_wrap.setAttribute("role", "slider");
	bar_wrap.setAttribute("aria-label", "Seek");
	bar_wrap.setAttribute("aria-valuemin", "0");
	bar_wrap.setAttribute("aria-valuemax", "100");
	bar_wrap.setAttribute("aria-valuenow", "0");
	bar_wrap.setAttribute("tabindex", "0");

	const has_waveform = Array.isArray(file.waveform) && file.waveform.length > 0;
	const bars = [];
	if (has_waveform) {
		bar_wrap.classList.add("waveform");
		const samples = file.waveform;
		const bucket_count = Math.min(40, Math.max(12, samples.length));
		const max_val = Math.max(1, ...samples);
		for (let i = 0; i < bucket_count; i++) {
			const idx = Math.floor((i / bucket_count) * samples.length);
			const pct = Math.max(16, Math.round((samples[idx] / max_val) * 100));
			const bar = element("span", "waveform-bar");
			bar.style.height = `${pct}%`;
			bar_wrap.append(bar);
			bars.push(bar);
		}
	}
	const progress_fill = element("span", "media-audio-progress");
	if (!has_waveform) bar_wrap.append(progress_fill);

	const time_row = element("div", "media-audio-times");
	const current_time_el = element("span", "media-audio-current", "0:00");
	const total_time_el = element("span", "media-audio-total", file.durationMs != null ? formatDuration(file.durationMs / 1000) : "--:--");
	const size_text = formatSize(file.sizeBytes);
	time_row.append(current_time_el, element("span", "media-audio-sep", "/"), total_time_el);
	if (size_text) time_row.append(element("span", "media-audio-size", ` - ${size_text}`));

	center.append(bar_wrap, time_row);

	const controls = element("div", "media-audio-actions");
	const speeds = [1, 1.5, 2];
	let speed_index = 0;
	const speed_btn = element("button", "media-speed-btn", "1×");
	speed_btn.type = "button";
	speed_btn.title = "Playback speed";

	const dl_btn = element("button", "media-icon-btn");
	dl_btn.type = "button";
	dl_btn.title = "Download";
	dl_btn.setAttribute("aria-label", "Download audio");
	void applyIcon(dl_btn, "arrow-circle-down", "↓");

	controls.append(speed_btn, dl_btn);
	card.append(play_btn, center, controls);

	let audio = null;
	let object_url = null;
	let loading = false;

	const updateProgress = (ratio) => {
		const clamped = Math.max(0, Math.min(1, ratio));
		bar_wrap.setAttribute("aria-valuenow", String(Math.round(clamped * 100)));
		if (has_waveform) {
			const active_count = Math.round(clamped * bars.length);
			bars.forEach((bar, index) => bar.classList.toggle("active", index < active_count));
		} else {
			progress_fill.style.width = `${clamped * 100}%`;
		}
	};

	const ensureAudio = async () => {
		if (audio) return audio;
		if (loading) return null;
		loading = true;
		const original_url = resolveMxcHttp(file.mxcUrl);
		if (!original_url) {
			loading = false;
			return null;
		}
		try {
			object_url = await mediaCache.getObjectUrl({
				mxcUrl: file.mxcUrl,
				fetchUrl: original_url,
				context: "original-open",
				kind: "original",
				encryptedFile: encrypted,
				contentType: file.mimetype ?? undefined
			});
			if (!object_url) throw new Error("audio unavailable");
			audio = new Audio(object_url);
			audio.playbackRate = speeds[speed_index];
			audio.addEventListener("loadedmetadata", () => {
				if (Number.isFinite(audio.duration)) total_time_el.textContent = formatDuration(audio.duration);
			});
			audio.addEventListener("timeupdate", () => {
				current_time_el.textContent = formatDuration(audio.currentTime);
				if (Number.isFinite(audio.duration) && audio.duration > 0) updateProgress(audio.currentTime / audio.duration);
			});
			audio.addEventListener("ended", () => {
				void applyIcon(play_btn, "play", "Play");
				play_btn.setAttribute("aria-label", `Play ${file.name}`);
				updateProgress(0);
				current_time_el.textContent = "0:00";
			});
			return audio;
		} catch {
			return null;
		} finally {
			loading = false;
		}
	};

	play_btn.addEventListener("click", async () => {
		const el_audio = await ensureAudio();
		if (!el_audio) return;
		if (el_audio.paused) {
			await el_audio.play().catch(() => {});
			void applyIcon(play_btn, "pause", "Pause");
			play_btn.setAttribute("aria-label", `Pause ${file.name}`);
		} else {
			el_audio.pause();
			void applyIcon(play_btn, "play", "Play");
			play_btn.setAttribute("aria-label", `Play ${file.name}`);
		}
	});

	bar_wrap.addEventListener("click", async (event) => {
		const el_audio = await ensureAudio();
		if (!el_audio || !Number.isFinite(el_audio.duration) || el_audio.duration <= 0) return;
		const rect = bar_wrap.getBoundingClientRect();
		const ratio = (event.clientX - rect.left) / rect.width;
		el_audio.currentTime = Math.max(0, Math.min(1, ratio)) * el_audio.duration;
		updateProgress(ratio);
	});

	speed_btn.addEventListener("click", () => {
		speed_index = (speed_index + 1) % speeds.length;
		const rate = speeds[speed_index];
		speed_btn.textContent = `${rate}×`;
		if (audio) audio.playbackRate = rate;
	});

	dl_btn.addEventListener("click", async () => {
		const el_audio = await ensureAudio();
		if (el_audio && object_url) triggerDownload(object_url, file.name);
	});

	return card;
};
