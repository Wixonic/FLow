// Animated-media policy, shared by <img> swaps (media-cache) and
// gifv <video> playback (message.js):
//   - GIFs and presence animate by default only while the window is
//     active (visible and focused).
//   - Avatars animate only on interaction: hover over the message,
//     member row, room row, you-bar (their containers), or an open
//     profile panel in normal mode.
//   - With prefers-reduced-motion, everything animates only on hover;
//     an open profile alone is not enough.
// The policy also toggles `flow-window-active` on <html>, which the
// presence pulse CSS keys off.

const WINDOW_ACTIVE_CLASS = "flow-window-active";
const REDUCED_MOTION_QUERY = "(prefers-reduced-motion: reduce)";
// Hover containers that count as interacting with an avatar.
const AVATAR_HOVER_CONTEXT = ".message,.member,.room,.you-bar,.you-panel,.profile-popover,.typing-bar,.mention-suggestions,.sw-row,.space";
const PROFILE_CONTEXT = ".profile-popover,.you-panel";

export const prefersReducedMotion = () =>
	typeof globalThis.matchMedia === "function" && globalThis.matchMedia(REDUCED_MOTION_QUERY).matches === true;

export const isWindowActive = () =>
	typeof document !== "undefined"
	&& document.hidden !== true
	&& (typeof document.hasFocus !== "function" || document.hasFocus());

export const shouldAnimateMedia = ({
	kind = "gif",
	hoverActive = false,
	profileActive = false,
	windowActive = isWindowActive(),
	reducedMotion = prefersReducedMotion()
} = {}) => {
	if (reducedMotion) return hoverActive === true;
	if (windowActive !== true) return false;
	if (kind === "avatar") return hoverActive === true || profileActive === true;
	return true;
};

const registrations = new Map();
let installed = false;
let evaluateQueued = false;

const isHoverActive = (element, registration) => {
	if (element.matches?.(":hover") === true) return true;
	const selector = registration.hoverContext ?? (registration.kind === "avatar" ? AVATAR_HOVER_CONTEXT : ".message");
	return element.closest?.(selector)?.matches?.(":hover") === true;
};

const isProfileActive = (element) => element.closest?.(PROFILE_CONTEXT) != null;

export const evaluateAnimatedMedia = () => {
	const windowActive = isWindowActive();
	const reducedMotion = prefersReducedMotion();
	for (const [element, registration] of registrations) {
		if (element.isConnected === true) registration.wasConnected = true;
		else if (registration.wasConnected) {
			registrations.delete(element);
			continue;
		}
		if (typeof registration.onAnimate !== "function") continue;
		const animate = shouldAnimateMedia({
			kind: registration.kind,
			hoverActive: isHoverActive(element, registration),
			profileActive: registration.kind === "avatar" && isProfileActive(element),
			windowActive,
			reducedMotion
		});
		if (animate === registration.lastAnimate) continue;
		registration.lastAnimate = animate;
		registration.onAnimate(animate);
	}
};

const queueEvaluation = () => {
	if (evaluateQueued || typeof requestAnimationFrame !== "function") {
		evaluateAnimatedMedia();
		return;
	}
	evaluateQueued = true;
	requestAnimationFrame(() => {
		evaluateQueued = false;
		evaluateAnimatedMedia();
	});
};

export const registerAnimatedMedia = (element, { kind = "gif", hoverContext = null, onAnimate } = {}) => {
	if (!element || typeof onAnimate !== "function") return () => {};
	installAnimationPolicy();
	const registration = { kind, hoverContext, onAnimate, wasConnected: element.isConnected === true, lastAnimate: null };
	registrations.set(element, registration);
	// Evaluate on the next frame so freshly inserted nodes have their
	// final ancestors (hover/profile contexts) in place.
	queueEvaluation();
	return () => {
		if (registrations.get(element) === registration) registrations.delete(element);
	};
};

const syncWindowActiveClass = () => {
	document.documentElement?.classList.toggle(WINDOW_ACTIVE_CLASS, isWindowActive());
};

export const installAnimationPolicy = () => {
	if (installed || typeof document === "undefined") return;
	installed = true;
	syncWindowActiveClass();
	window.addEventListener("focus", () => { syncWindowActiveClass(); evaluateAnimatedMedia(); });
	window.addEventListener("blur", () => { syncWindowActiveClass(); evaluateAnimatedMedia(); });
	document.addEventListener("visibilitychange", () => { syncWindowActiveClass(); evaluateAnimatedMedia(); });
	// :hover is only accurate after the pointer move settles, hence
	// the rAF-queued evaluation in queueEvaluation.
	document.addEventListener("mouseover", queueEvaluation, { passive: true });
	document.addEventListener("mouseout", queueEvaluation, { passive: true });
	try {
		const query = globalThis.matchMedia?.(REDUCED_MOTION_QUERY);
		query?.addEventListener?.("change", evaluateAnimatedMedia);
	} catch { /* older engines: evaluated on the next interaction */ }
};

installAnimationPolicy();
