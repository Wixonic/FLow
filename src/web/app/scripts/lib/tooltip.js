// Centralized hover tooltips: explicit [tooltip] attributes win, and
// every other link shows its full destination without the scheme.

let tooltipElement = null;
let tooltipTarget = null;
let tooltipIsLink = false;

export const linkTooltipText = (href) => {
	if (typeof href !== "string") return null;
	let value = href.trim();
	if (!value || /^(blob|data|javascript):/i.test(value)) return null;
	value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
	value = value.replace(/^[a-z][a-z0-9+.-]*:/i, "");
	return value || null;
};

const getTooltip = () => {
	if (!tooltipElement) {
		tooltipElement = document.createElement("div");
		tooltipElement.classList.add("tooltip");
		(document.querySelector(".flow-app") ?? document.body).appendChild(tooltipElement);
	}
	return tooltipElement;
};

// An explicit [tooltip] on the way up wins over an enveloping link;
// otherwise the nearest a[href] with a displayable destination is used.
const findTooltipTarget = (element) => {
	let current = element;
	let link = null;
	while (current) {
		if (current.hasAttribute?.("tooltip")) return current;
		if (!link && current.tagName === "A" && linkTooltipText(current.href)) link = current;
		current = current.parentElement;
	}
	return link;
};

const positionLinkTooltip = (target) => {
	const tooltip = getTooltip();
	const rect = target.getBoundingClientRect();
	const gap = 8;
	const margin = 8;
	const tw = tooltip.offsetWidth;
	const th = tooltip.offsetHeight;

	let top = rect.bottom + gap;
	if (top + th > window.innerHeight - margin) top = rect.top - gap - th;
	const left = rect.left + gap;

	tooltip.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - th - margin))}px`;
	tooltip.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - tw - margin))}px`;
};

const positionTooltip = (target) => {
	if (tooltipIsLink && !target.hasAttribute?.("tooltip-orientation")) {
		positionLinkTooltip(target);
		return;
	}

	const tooltip = getTooltip();
	const rect = target.getBoundingClientRect();
	const gap = 8;
	const margin = 4;
	const tw = tooltip.offsetWidth;
	const th = tooltip.offsetHeight;

	let orientation = target.getAttribute("tooltip-orientation") ?? "right";
	if (orientation === "right" && rect.right + gap + tw > window.innerWidth - margin) orientation = "left";
	else if (orientation === "left" && rect.left - gap - tw < margin) orientation = "right";
	else if (orientation === "top" && rect.top - gap - th < margin) orientation = "bottom";
	else if (orientation === "bottom" && rect.bottom + gap + th > window.innerHeight - margin) orientation = "top";

	let top;
	let left;
	switch (orientation) {
		case "left":
			top = rect.top + (rect.height - th) / 2;
			left = rect.left - gap - tw;
			break;
		case "top":
			top = rect.top - gap - th;
			left = rect.left + (rect.width - tw) / 2;
			break;
		case "bottom":
			top = rect.bottom + gap;
			left = rect.left + (rect.width - tw) / 2;
			break;
		default:
			top = rect.top + (rect.height - th) / 2;
			left = rect.right + gap;
	}

	tooltip.style.top = `${Math.max(margin, Math.min(top, window.innerHeight - th - margin))}px`;
	tooltip.style.left = `${Math.max(margin, Math.min(left, window.innerWidth - tw - margin))}px`;
};

const showTooltip = (target) => {
	const tooltip = getTooltip();
	tooltipTarget = target;
	tooltipIsLink = !target.hasAttribute?.("tooltip") && target.tagName === "A";
	tooltip.classList.toggle("link-tooltip", tooltipIsLink);
	tooltip.textContent = tooltipIsLink ? linkTooltipText(target.href) ?? "" : target.getAttribute("tooltip") || "";
	tooltip.style.opacity = "1";
	positionTooltip(target);
};

const hideTooltip = () => {
	tooltipTarget = null;
	tooltipIsLink = false;
	if (tooltipElement) tooltipElement.style.opacity = "0";
};

if (typeof document !== "undefined") {
	document.addEventListener("mouseover", (event) => {
		const target = findTooltipTarget(event.target);
		if (target) showTooltip(target);
	});

	document.addEventListener("mouseout", (event) => {
		const from = findTooltipTarget(event.target);
		const to = findTooltipTarget(event.relatedTarget);
		if (from && from !== to) hideTooltip();
	});

	document.addEventListener("focusin", (event) => {
		const target = findTooltipTarget(event.target);
		if (target) showTooltip(target);
	});

	document.addEventListener("focusout", hideTooltip);
	// Activating a control usually moves it or opens something over it.
	document.addEventListener("click", hideTooltip, true);
}

if (typeof window !== "undefined") {
	window.addEventListener("scroll", hideTooltip, { capture: true, passive: true });
	window.addEventListener("resize", () => { if (tooltipTarget) positionTooltip(tooltipTarget); });
}
