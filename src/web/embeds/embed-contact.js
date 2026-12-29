import { local_storage, session_storage } from "../shared/storage.js";
import { createEmbedIcon } from "./embed-markup.js";

const randomCode = () => {
	const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
	let value = "";
	for (let i = 0; i < 8; i++) value += chars[Math.floor(Math.random() * chars.length)];
	return value.slice(0, 4) + "-" + value.slice(4);
};

const initContacts = (root, profile) => {
	const account_key = `flow:embed:account:${profile.id}`;
	const code_key = `flow:followup:${profile.id}`;
	const legacy_code_key = "flow:followup";
	const sample_message = `Hi ${profile.displayName}, I had a question about FLow and embeds.`;

	root.querySelectorAll("[data-contact]").forEach((card) => {
		const acct = card.querySelector(".eacct");
		const trigger = card.querySelector(".eacct-trigger");
		const opts = [...card.querySelectorAll(".eopt")];
		const trigger_av = card.querySelector("[data-acc-av]");
		const trigger_name = card.querySelector("[data-acc-name]");
		const trigger_handle = card.querySelector("[data-acc-handle]");
		const textarea = card.querySelector("textarea");
		const err = card.querySelector("[data-err]");
		const send = card.querySelector("[data-send]");
		const resume = card.querySelector("[data-resume]");
		const code_input = card.querySelector("[data-code-input]");
		const code_err = card.querySelector("[data-code-err]");
		const resume_go = card.querySelector("[data-resume-go]");
		const resume_cancel = card.querySelector("[data-resume-cancel]");
		const thread = card.querySelector("[data-thread]");
		const thread_msg = card.querySelector("[data-thread-msg]");
		const thread_av = card.querySelector("[data-thread-av]");
		const thread_name = card.querySelector("[data-thread-name]");
		const thread_handle = card.querySelector("[data-thread-handle]");
		const accepted_line = card.querySelector("[data-accepted-line]");
		const lock = card.querySelector("[data-lock]");
		const composer = card.querySelector("[data-composer]");
		const reply_input = card.querySelector("[data-reply-input]");
		const reply_send = card.querySelector("[data-reply-send]");
		const code_el = card.querySelector("[data-code]");
		const copy = card.querySelector("[data-copy]");
		const persist = card.querySelector("[data-persist]");
		const original_send = send ? send.textContent : "";
		let sending = false;
		let last_opt = null;

		const paintAvatar = (el, opt) => {
			if (!el || !opt) return;
			el.className = `eavmini${opt.dataset.av ? ` ${opt.dataset.av}` : ""}`;
			if (opt.dataset.initial) el.textContent = opt.dataset.initial;
			else el.replaceChildren(createEmbedIcon("user"));
		};
		const selected = () => opts.find((opt) => opt.getAttribute("aria-selected") === "true") || opts[0];
		const syncTrigger = () => {
			const opt = selected();
			if (!opt) return;
			card.dataset.account = opt.dataset.acc;
			paintAvatar(trigger_av, opt);
			if (trigger_name) trigger_name.textContent = opt.dataset.name;
			if (trigger_handle) trigger_handle.textContent = opt.dataset.handle;
		};
		const setOpen = (open) => {
			acct?.classList.toggle("open", open);
			trigger?.setAttribute("aria-expanded", String(open));
		};
		const markLastUsed = (opt) => {
			opts.forEach((option) => option.querySelector(".etag")?.remove());
			if (!opt) return;
			const tag = document.createElement("span");
			tag.className = "etag";
			tag.textContent = "LAST USED";
			opt.insertBefore(tag, opt.querySelector(".eopt-check"));
		};
		const selectOption = (opt) => {
			opts.forEach((option) => option.setAttribute("aria-selected", String(option === opt)));
			markLastUsed(opt);
			session_storage.setItem(account_key, opt.dataset.acc);
			syncTrigger();
			setOpen(false);
			trigger?.focus();
		};
		opts.forEach((opt) => opt.addEventListener("click", (event) => {
			event.stopPropagation();
			selectOption(opt);
		}));
		trigger?.addEventListener("click", (event) => {
			event.stopPropagation();
			setOpen(!acct.classList.contains("open"));
		});
		document.addEventListener("click", (event) => {
			if (acct?.classList.contains("open") && !acct.contains(event.target)) setOpen(false);
		});
		card.addEventListener("keydown", (event) => {
			if (event.key === "Escape" && acct?.classList.contains("open")) {
				setOpen(false);
				trigger?.focus();
			}
		});

		const setPersist = (saved) => {
			if (!persist) return;
			persist.classList.toggle("saved", saved);
			persist.setAttribute("aria-pressed", String(saved));
			const label = persist.querySelector("span");
			if (label) label.textContent = saved ? "Saved to this browser" : "Save to this browser";
		};
		const clearExtras = () => thread?.querySelectorAll(".emsg.extra").forEach((message) => message.remove());
		const setAccepted = (accepted) => {
			card.classList.toggle("accepted", accepted);
			if (accepted_line) accepted_line.hidden = !accepted;
			if (lock) lock.hidden = accepted;
			if (composer) composer.hidden = !accepted;
		};
		const fillThread = (text, opt, code, { saved = false } = {}) => {
			last_opt = opt;
			clearExtras();
			setAccepted(false);
			if (thread_msg) thread_msg.textContent = text;
			paintAvatar(thread_av, opt);
			if (thread_name) thread_name.textContent = opt.dataset.name;
			if (thread_handle) thread_handle.textContent = opt.dataset.handle;
			if (code_el) code_el.textContent = code;
			if (reply_input) reply_input.value = "";
			copy?.classList.remove("copied");
			copy?.setAttribute("aria-label", "Copy follow-up code");
			setPersist(saved);
			card.classList.remove("resuming");
			card.classList.add("sent");
			card.dataset.threadCode = code;
			if (thread) thread.scrollTop = 0;
			session_storage.setItem(code_key, code);
		};
		const appendReply = () => {
			const text = reply_input ? reply_input.value.trim() : "";
			if (!text || !last_opt) return;
			const message = document.createElement("div");
			message.className = "emsg extra";
			const bubble = document.createElement("div");
			bubble.className = "ebubble";
			bubble.textContent = text;
			const who = document.createElement("div");
			who.className = "emsg-who";
			const av = document.createElement("span");
			paintAvatar(av, last_opt);
			const name = document.createElement("b");
			name.textContent = last_opt.dataset.name;
			const handle = document.createElement("span");
			handle.className = "who-handle";
			handle.textContent = last_opt.dataset.handle;
			who.append(av, name, handle);
			message.append(bubble, who);
			thread?.appendChild(message);
			if (reply_input) reply_input.value = "";
			if (thread) thread.scrollTop = thread.scrollHeight;
			reply_input?.focus();
		};
		reply_send?.addEventListener("click", (event) => {
			event.stopPropagation();
			appendReply();
		});
		reply_input?.addEventListener("keydown", (event) => {
			if (event.key === "Enter") {
				event.preventDefault();
				appendReply();
			}
		});

		textarea?.addEventListener("input", () => {
			textarea.removeAttribute("aria-invalid");
			err?.classList.remove("show");
		});
		send?.addEventListener("click", () => {
			if (sending) return;
			const text = textarea ? textarea.value.trim() : "";
			if (!text) {
				textarea?.setAttribute("aria-invalid", "true");
				err?.classList.add("show");
				textarea?.focus();
				return;
			}
			sending = true;
			send.disabled = true;
			send.textContent = "Sending…";
			const opt = selected();
			setTimeout(() => {
				sending = false;
				send.disabled = false;
				send.textContent = original_send;
				fillThread(text, opt, randomCode());
				textarea.value = "";
			}, 650);
		});

		const savedCode = () => {
			const value = local_storage.getItem(code_key) || local_storage.getItem(legacy_code_key) || "";
			return /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(value) ? value : "";
		};
		const openResume = () => {
			card.classList.remove("sent");
			card.classList.add("resuming");
			delete card.dataset.threadCode;
			clearExtras();
			setAccepted(false);
			if (code_input) { code_input.value = ""; code_input.removeAttribute("aria-invalid"); }
			code_err?.classList.remove("show");
			setOpen(false);
			code_input?.focus();
		};
		const closeResume = () => {
			card.classList.remove("resuming");
			if (code_input) code_input.removeAttribute("aria-invalid");
			code_err?.classList.remove("show");
			trigger?.focus();
		};
		const submitResume = () => {
			if (!code_input) return;
			const code = code_input.value.trim().toUpperCase();
			if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
				code_input.setAttribute("aria-invalid", "true");
				code_err?.classList.add("show");
				code_input.focus();
				return;
			}
			card.classList.remove("resuming");
			fillThread(sample_message, selected(), code);
		};
		code_input?.addEventListener("input", () => {
			const raw = code_input.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 8);
			code_input.value = raw.length > 4 ? `${raw.slice(0, 4)}-${raw.slice(4)}` : raw;
			code_input.removeAttribute("aria-invalid");
			code_err?.classList.remove("show");
		});
		code_input?.addEventListener("keydown", (event) => {
			if (event.key === "Enter") { event.preventDefault(); submitResume(); }
			if (event.key === "Escape") { event.preventDefault(); closeResume(); }
		});
		resume_go?.addEventListener("click", (event) => { event.stopPropagation(); submitResume(); });
		resume_cancel?.addEventListener("click", (event) => { event.stopPropagation(); closeResume(); });
		resume?.addEventListener("click", () => {
			const saved = savedCode();
			if (saved) fillThread(sample_message, selected(), saved, { saved: true });
			else openResume();
		});

		const stored_account = session_storage.getItem(account_key);
		const initial_opt = opts.find((opt) => opt.dataset.acc === stored_account) || selected() || opts[0];
		if (initial_opt) {
			opts.forEach((opt) => opt.setAttribute("aria-selected", String(opt === initial_opt)));
			markLastUsed(initial_opt);
		}
		syncTrigger();
	});
};

/* ---------- Copy code + save to browser ---------- */
const initCodeActions = (root, profile) => {
	const code_key = `flow:followup:${profile.id}`;
	root.querySelectorAll("[data-copy]").forEach((button) => {
		let timer;
		button.addEventListener("click", async (event) => {
			event.stopPropagation();
			const card = button.closest(".econtact");
			const code = card?.querySelector(".ecodeline b")?.textContent.trim() || "";
			try { await navigator.clipboard.writeText(code); } catch { /* clipboard may be unavailable */ }
			button.classList.add("copied");
			button.setAttribute("aria-label", "Copied");
			clearTimeout(timer);
			timer = setTimeout(() => {
				button.classList.remove("copied");
				button.setAttribute("aria-label", "Copy follow-up code");
			}, 1600);
		});
	});
	root.querySelectorAll("[data-persist]").forEach((button) => {
		button.addEventListener("click", (event) => {
			event.stopPropagation();
			const card = button.closest(".econtact");
			const code = card?.querySelector(".ecodeline b")?.textContent.trim() || "";
			local_storage.setItem(code_key, code);
			button.classList.add("saved");
			button.setAttribute("aria-pressed", "true");
			const label = button.querySelector("span");
			if (label) label.textContent = "Saved to this browser";
		});
	});
};

export const bindContactCards = (root, profile) => {
	initContacts(root, profile);
	initCodeActions(root, profile);
};
