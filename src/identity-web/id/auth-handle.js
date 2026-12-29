import { ApiError, apiFetch } from "./api.js";

export const bindHandlePanel = ({ $, panel, clearPanelMessages: clear_panel_messages, setPanel: set_panel, completeAuth: complete_auth, showError: show_error, errorText: error_text }) => {
	let handle_context = null;
	let current_handle = "";
	let handle_available = false;
	let handle_check_sequence = 0;
	let handle_debounce = null;

	const setHandleCheck = (state, text) => {
		const check = $("[data-handle-check]", panel("handle"));
		if (!check) return;
		if (!text) {
			check.hidden = true;
			check.textContent = "";
			check.className = "handle-check";
			return;
		}
		check.hidden = false;
		check.className = `handle-check${state === "ok" ? "" : state === "pending" ? " pending" : " bad"}`;
		check.textContent = text;
		if (state === "ok") {
			const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
			svg.setAttribute("class", "ic xs");
			svg.setAttribute("aria-hidden", "true");
			const use = document.createElementNS(svg.namespaceURI, "use");
			use.setAttribute("href", "#i-check");
			svg.append(use);
			check.prepend(svg);
		}
	};

	const syncHandleSubmit = () => {
		const submit = $("[data-handle-submit]", panel("handle"));
		if (!submit) return;
		submit.disabled = !(handle_available && handle_context);
		submit.textContent = current_handle ? `Claim @${current_handle}` : "Claim handle";
	};

	const setupHandle = (context) => {
		handle_context = context;
		clearTimeout(handle_debounce);
		handle_check_sequence += 1;
		handle_available = false;
		current_handle = "";
		const form = panel("handle");
		clear_panel_messages(form);
		const input = $("[data-handle-input]", form);
		if (input) input.value = "";
		setHandleCheck("pending", "");
		syncHandleSubmit();
		const pill = $("[data-verified-pill]", form);
		const kicker = $("[data-handle-kicker]", form);
		if (context.type === "oauth") {
			if (pill) {
				pill.hidden = false;
				const email = $("[data-verified-email]", pill);
				if (email) email.textContent = context.email;
				const use = $("[data-verified-icon]", pill);
				if (use) use.setAttribute("href", `#b-${context.provider === "discord" ? "discord" : "github"}`);
			}
			if (kicker) kicker.hidden = true;
		} else {
			if (pill) pill.hidden = true;
			if (kicker) kicker.hidden = false;
		}
		set_panel("handle");
		if (window.matchMedia?.("(pointer: fine)")?.matches) setTimeout(() => input?.focus(), 30);
	};

	const checkHandle = async (raw) => {
		const value = raw.trim().toLowerCase();
		current_handle = value;
		syncHandleSubmit();
		if (!value) {
			setHandleCheck("pending", "");
			return;
		}
		if (!/^[a-z][a-z0-9_]{2,29}$/.test(value)) {
			handle_available = false;
			setHandleCheck("bad", "invalid");
			syncHandleSubmit();
			return;
		}
		const sequence = ++handle_check_sequence;
		setHandleCheck("pending", "checking");
		try {
			const result = await apiFetch(`/api/v1/handles/${encodeURIComponent(value)}`);
			if (sequence !== handle_check_sequence) return;
			handle_available = Boolean(result.available);
			if (handle_available) setHandleCheck("ok", "available");
			else setHandleCheck("bad", result.reason === "reserved" ? "reserved" : "taken");
		} catch {
			if (sequence !== handle_check_sequence) return;
			handle_available = false;
			setHandleCheck("bad", "unavailable");
		}
		syncHandleSubmit();
	};

	$("[data-handle-input]", panel("handle"))?.addEventListener("input", (event) => {
		const raw = event.currentTarget.value;
		handle_check_sequence += 1;
		if (handle_debounce) clearTimeout(handle_debounce);
		const value = raw.trim().toLowerCase();
		current_handle = value;
		handle_available = false;
		syncHandleSubmit();
		if (value === "") {
			setHandleCheck("pending", "");
			return;
		}
		if (!/^[a-z][a-z0-9_]{2,29}$/.test(value)) {
			setHandleCheck("bad", "invalid");
			return;
		}
		setHandleCheck("pending", "checking");
		handle_debounce = setTimeout(() => { void checkHandle(raw); }, 220);
	});

	$("#handle-form")?.addEventListener("submit", async (event) => {
		event.preventDefault();
		if (!handle_context || !handle_available) return;
		const form = event.currentTarget;
		clear_panel_messages(form);
		const submit = $("[data-handle-submit]", form);
		submit.disabled = true;
		try {
			if (handle_context.type === "oauth") {
				await apiFetch("/api/v1/oauth/complete", { method: "POST", body: { handle: current_handle } });
			} else {
				await apiFetch("/api/v1/handles/claim", { method: "POST", body: { token: handle_context.token, handle: current_handle } });
			}
			complete_auth();
		} catch (error) {
			submit.disabled = false;
			syncHandleSubmit();
			show_error("handle", error_text(error));
			if (error instanceof ApiError && (error.code === "HANDLE_TAKEN" || error.code === "INVALID_HANDLE")) {
				handle_available = false;
				setHandleCheck("bad", "taken");
				syncHandleSubmit();
			}
		}
	});

	return setupHandle;
};
