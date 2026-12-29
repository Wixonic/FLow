const hexToRgb = (hex) => {
	let h = String(hex).trim().replace("#", "");
	if (h.length === 3) h = h.split("").map((c) => c + c).join("");
	if (h.length !== 6) return [0, 0, 0];
	return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
};
const normalizeHex = (value, fallback) => {
	const h = String(value ?? "").trim().replace("#", "");
	return /^[0-9a-f]{3}$/i.test(h) || /^[0-9a-f]{6}$/i.test(h) ? `#${h.toLowerCase()}` : fallback;
};
const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); };
const luminance = (hex) => { const [r, g, b] = hexToRgb(hex); return 0.2126 * toLin(r) + 0.7152 * toLin(g) + 0.0722 * toLin(b); };
const contrast = (a, b) => { const l1 = luminance(a), l2 = luminance(b); return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05); };
const inkOn = (accent) => (contrast(accent, "#ffffff") > contrast(accent, "#000000") ? "#ffffff" : "#000000");

export const applyTheme = (theme) => {
	const bg = normalizeHex(theme?.bg, "#050506");
	const tx = normalizeHex(theme?.text, "#ffffff");
	const ac = normalizeHex(theme?.accent, "#7dd3fc");
	const on = inkOn(ac);
	const vars = { "--e-bg": bg, "--e-text": tx, "--e-accent": ac, "--e-on": on };
	for (const [name, value] of Object.entries(vars)) document.documentElement.style.setProperty(name, value);
};
