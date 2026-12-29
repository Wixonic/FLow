import { safeHttps } from "./embed-markup.js";

export const formatCounter = (index, total) => `${String(index + 1).padStart(2, "0")} / ${String(total).padStart(2, "0")}`;

export const initCarousels = (root) => {
	root.querySelectorAll("[data-carousel]").forEach((carousel) => {
		const slides = [...carousel.querySelectorAll(".eslide")];
		const dots = [...carousel.querySelectorAll(".edots button")];
		const prev = carousel.querySelector("[data-prev]");
		const next = carousel.querySelector("[data-next]");
		const counter = carousel.querySelector("[data-counter]");
		const title_el = carousel.querySelector("[data-car-title]");
		const sub_el = carousel.querySelector("[data-car-sub]");
		let index = Math.max(0, slides.findIndex((slide) => slide.classList.contains("active")));

		const stop = (slide) => {
			slide.classList.remove("playing");
			const time = slide.querySelector(".etime");
			const duration = slide.dataset.duration || "3:42";
			if (time) time.textContent = `0:00 / ${duration}`;
			const audio_btn = slide.querySelector(".eplay");
			if (audio_btn && slide.classList.contains("eaudio")) audio_btn.setAttribute("aria-label", "Play audio");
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
			if (title_el && current?.dataset.title) title_el.textContent = current.dataset.title;
			if (sub_el && current?.dataset.sub) sub_el.textContent = current.dataset.sub;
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
		let touch_x = null;
		stage?.addEventListener("touchstart", (event) => {
			touch_x = event.touches[0]?.clientX ?? null;
		}, { passive: true });
		stage?.addEventListener("touchend", (event) => {
			if (touch_x === null) return;
			const end_x = event.changedTouches[0]?.clientX ?? touch_x;
			const delta = end_x - touch_x;
			touch_x = null;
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
export const initYoutube = (root) => {
	root.querySelectorAll("[data-yt]").forEach((yt) => {
		const play = yt.querySelector(".eplay");
		play?.addEventListener("click", (event) => {
			event.stopPropagation();
			const stage = yt.querySelector(".estage");
			if (!stage) return;
			const video_id = yt.dataset.videoId || "";
			const url = safeHttps(yt.dataset.videoUrl);
			if (/^[a-zA-Z0-9_-]{11}$/.test(video_id)) {
				const iframe = document.createElement("iframe");
				iframe.src = `https://www.youtube-nocookie.com/embed/${video_id}?autoplay=1&rel=0`;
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
