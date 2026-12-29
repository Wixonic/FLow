import { store } from "../../../../scripts/matrix/store.js";
import { element } from "../../../../scripts/lib/element.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";
import { TIMELINE_CONFIG } from "../../../../scripts/config.js";
import { markdownToMatrixContent } from "../../../../scripts/lib/formatting.js";
import { ComposerEditor } from "./composer-editor.js";
import { userAvatar } from "./user.js";

export class ComposerController {
	constructor(container, room_id, room, timeline, typing) {
		const composer = container.querySelector(".message-input");
		const editor = new ComposerEditor(composer);
		const { applyEditingHighlight: apply_editing_highlight, ensureMessageVisible: ensure_message_visible } = timeline;
		const self_id = store.selfId;
		let disposed = false;
		let suggestions_timer = null;

		const composer_bar = container.querySelector(".composer-bar");
		const composer_bar_text = composer_bar?.querySelector(".composer-bar-text");
		const composer_bar_icon = composer_bar?.querySelector(".composer-bar-icon");
		const suggestions_el = container.querySelector(".mention-suggestions");
		const attach_button = container.querySelector(".attach");
		const file_input = container.querySelector(".file-input");
		const send_button = container.querySelector(".send-button");
		const deposit_bar = container.querySelector(".files-deposit-bar");
		const deposit_text = deposit_bar?.querySelector(".files-deposit-text");

		let pending_big_file = null;
		let deposit_expiry_days = 7;
		const renderDepositText = () => {
			if (deposit_text && pending_big_file) {
				deposit_text.textContent = `${pending_big_file.name} is over 256 MiB and would be shared via FLow Files, expiring in ${deposit_expiry_days} day${deposit_expiry_days === 1 ? "" : "s"}`;
			}
		};

		let reply_target = null; // { eventId, authorName, text }
		let edit_target = null; // { eventId }
		let note_timer = null;
		let sending = false;
		let suggestion_members = [];
		let active_suggestion_index = 0;

		const defaultPlaceholder = () => (room.kind === "dm" ? `Message ${room.name}` : `Message #${room.name}`);

		const renderComposerBar = () => {
			if (!composer_bar) return;
			editor.setComposerPlaceholder(edit_target ? "Edit message" : defaultPlaceholder());
			if (composer_bar_icon) composer_bar_icon.hidden = composer_bar.dataset.note ? true : !reply_target;
			if (composer_bar.dataset.note) composer_bar_text.textContent = composer_bar.dataset.note;
			else if (edit_target) composer_bar_text.textContent = "Editing message";
			else if (reply_target) composer_bar_text.textContent = `Replying to ${reply_target.authorName} - ${reply_target.text}`;
			else {
				composer_bar.hidden = true;
				return;
			}
			composer_bar.hidden = false;
		};

		const flashNote = (text) => {
			if (!composer_bar || disposed) return;
			composer_bar.dataset.note = text;
			renderComposerBar();
			clearTimeout(note_timer);
			note_timer = setTimeout(() => {
				delete composer_bar.dataset.note;
				renderComposerBar();
			}, 4000);
		};

		const autoresize = () => {
			if (!composer) return;
			composer.style.height = "auto";
			composer.style.height = `${Math.min(composer.scrollHeight, TIMELINE_CONFIG.composer_max_height_px)}px`;
		};

		const closeSuggestions = () => {
			if (!suggestions_el) return;
			suggestions_el.hidden = true;
			suggestions_el.replaceChildren();
			suggestion_members = [];
			active_suggestion_index = 0;
		};

		const mentionQueryAtCaret = () => {
			if (!composer) return null;
			const text = editor.composerRawText();
			const caret = editor.composerCaretOffset() ?? text.length;
			const match = text.slice(0, caret).match(/(^|\s)@([\w.-]*)$/);
			return match ? { start: caret - match[2].length - 1, query: match[2].toLowerCase(), caret } : null;
		};

		const openSuggestions = () => {
			if (!suggestions_el || !composer || composer.disabled) return closeSuggestions();
			const found = mentionQueryAtCaret();
			if (!found) return closeSuggestions();
			suggestion_members = store.getMembers(room_id)
				.filter((member) => member.membership !== "invite")
				.filter((member) => member.name.toLowerCase().includes(found.query) || member.id.replace(/^@/, "").split(":")[0].toLowerCase().includes(found.query))
				.slice(0, 8);
			if (suggestion_members.length === 0) return closeSuggestions();
			active_suggestion_index = Math.min(active_suggestion_index, suggestion_members.length - 1);
			suggestions_el.replaceChildren(...suggestion_members.map((member, index) => {
				const option = element("div", `mention-option${index === active_suggestion_index ? " active" : ""}`);
				option.setAttribute("role", "option");
				const texts = element("span", "mention-option-texts");
				texts.append(element("span", "mention-option-name", member.name), element("span", "mention-option-id", member.id));
				option.append(userAvatar(member, { presence: false }), texts);
				if (member.ghost) {
					const glyph = element("span", "discord-glyph");
					glyph.title = "ghost Discord";
					glyph.setAttribute("role", "img");
					glyph.setAttribute("aria-label", "ghost Discord");
					void applyIcon(glyph, "discord");
					option.append(glyph);
				}
				option.addEventListener("mousedown", (event) => { event.preventDefault(); insertSuggestion(member); });
				return option;
			}));
			suggestions_el.hidden = false;
		};

		const insertSuggestion = (member) => {
			const found = mentionQueryAtCaret();
			if (!found || !composer) return closeSuggestions();
			const text = editor.composerRawText();
			const caret = found.start + member.id.length + 1;
			closeSuggestions();
			editor.setComposerText(`${text.slice(0, found.start)}${member.id} ${text.slice(found.caret)}`, caret);
			autoresize();
			composer.focus();
			editor.restoreComposerCaret(caret);
		};

		const clearComposerModes = () => {
			reply_target = null;
			edit_target = null;
			apply_editing_highlight(null);
			renderComposerBar();
		};

		const onComposerBarCancel = () => {
			const was_edit = Boolean(edit_target);
			clearComposerModes();
			if (was_edit && composer) {
				editor.setComposerText("");
				autoresize();
			}
			composer?.focus();
		};

		const onComposerBlur = () => {
			typing.stop();
			clearTimeout(suggestions_timer);
			suggestions_timer = setTimeout(closeSuggestions, 120);
		};

		const onComposerClick = () => openSuggestions();

		const onComposerPaste = (event) => {
			const text = event.clipboardData?.getData("text/plain") ?? "";
			if (!text) return;
			event.preventDefault();
			// Prefer the native insertion (the following input event
			// re-renders formatting); fall back to a serialized splice.
			if (document.execCommand?.("insertText", false, text)) return;
			const { start, end } = editor.composerSelectionOffsets();
			const raw = editor.composerRawText();
			editor.setComposerText(`${raw.slice(0, start)}${text}${raw.slice(end)}`, start + text.length);
			autoresize();
		};

		const submitComposer = async () => {
			const text = editor.getComposerText().trim();
			if (!text || sending || !store.client) return;
			sending = true;
			typing.stop();
			closeSuggestions();

			// Build the content from the current modes, then clear the
			// composer optimistically (the local echo shows the message
			// right away); restore everything if the send fails.
			const failed_edit_target = edit_target;
			const failed_reply_target = reply_target;
			const base_content = markdownToMatrixContent(text);
			// Full MXIDs ping as-is; bare @localpart resolves against the room
			// members (what the suggestion dropdown inserts is always full).
			const members = store.getMembers(room_id);
			const mentioned_user_ids = [...new Set([...text.matchAll(/(?<![\w.-])@([\w.-]+)(?::([\w.-]+))?/g)].map(([, localpart, server]) => {
				if (server) return `@${localpart}:${server}`;
				return members.find((member) => member.id.replace(/^@/, "").split(":")[0].toLowerCase() === localpart.toLowerCase())?.id ?? null;
			}).filter((user_id) => user_id && user_id !== self_id))];
			if (mentioned_user_ids.length > 0) base_content["m.mentions"] = { user_ids: mentioned_user_ids };
			let content;
			if (edit_target) {
				content = {
					...base_content,
					"m.new_content": { ...base_content },
					"m.relates_to": { rel_type: "m.replace", event_id: edit_target.eventId }
				};
			} else if (reply_target) {
				const parent = store.getMessageView(room_id, reply_target.eventId);
				const quoted = parent && !parent.redacted && parent.text
					? `${parent.text.split("\n").map((line) => `> ${line}`).join("\n")}\n\n`
					: "";
				content = {
					...base_content,
					body: quoted + base_content.body,
					"m.relates_to": { "m.in_reply_to": { event_id: reply_target.eventId } }
				};
			} else {
				content = base_content;
			}
			clearComposerModes();
			editor.setComposerText("");
			autoresize();

			try {
				if (failed_edit_target) await store.client.sendEvent(room_id, "m.room.message", content);
				else await store.client.sendMessage(room_id, content);
			} catch (error) {
				console.error("flow: send failed", error);
				if (disposed) return;
				edit_target = failed_edit_target;
				reply_target = failed_reply_target;
				apply_editing_highlight(edit_target?.eventId ?? null);
				if (composer) {
					editor.setComposerText(text);
					autoresize();
				}
				renderComposerBar();
				flashNote("Failed to send message");
			} finally {
				sending = false;
			}
		};

		const onComposerInput = (event) => {
			if (!event.isComposing) editor.applyComposerFormatting();
			autoresize();
			if (!store.client || disposed) return;
			typing.update(Boolean(editor.getComposerText().trim()));
			active_suggestion_index = 0;
			openSuggestions();
		};

		const onComposerKeydown = (event) => {
			if (!suggestions_el?.hidden && suggestion_members.length > 0) {
				if (event.key === "ArrowDown") { event.preventDefault(); active_suggestion_index = (active_suggestion_index + 1) % suggestion_members.length; openSuggestions(); return; }
				if (event.key === "ArrowUp") { event.preventDefault(); active_suggestion_index = (active_suggestion_index - 1 + suggestion_members.length) % suggestion_members.length; openSuggestions(); return; }
				if (event.key === "Enter" || event.key === "Tab") { event.preventDefault(); insertSuggestion(suggestion_members[active_suggestion_index]); return; }
				if (event.key === "Escape") { closeSuggestions(); return; }
			}
			if (event.key === "Enter" && event.shiftKey) {
				event.preventDefault();
				const { start, end } = editor.composerSelectionOffsets();
				const text = editor.composerRawText();
				editor.setComposerText(`${text.slice(0, start)}\n${text.slice(end)}`, start + 1);
				autoresize();
			} else if (event.key === "Enter" && !event.shiftKey) {
				event.preventDefault();
				void submitComposer();
			} else if (event.key === "Escape" && (reply_target || edit_target)) {
				onComposerBarCancel();
			}
		};

		const imageInfo = async (file) => {
			try {
				const url = URL.createObjectURL(file);
				const img = new Image();
				await new Promise((resolve, reject) => {
					img.onload = resolve;
					img.onerror = reject;
					img.src = url;
				});
				const info = { width: img.naturalWidth, height: img.naturalHeight };
				URL.revokeObjectURL(url);
				return info;
			} catch {
				return {};
			}
		};

		const uploadAndSend = async (file) => {
			const { content_uri: mxc_url } = await store.client.uploadContent(file);
			const type = file.type || "";
			let msgtype = "m.file";
			const info = { size: file.size };
			if (type) info.mimetype = type;
			if (type.startsWith("image/")) {
				msgtype = "m.image";
				Object.assign(info, await imageInfo(file));
			} else if (type.startsWith("video/")) {
				msgtype = "m.video";
			} else if (type.startsWith("audio/")) {
				msgtype = "m.audio";
			}
			const content = { msgtype, body: file.name, url: mxc_url, info };
			if (reply_target) {
				content["m.relates_to"] = { "m.in_reply_to": { event_id: reply_target.eventId } };
				reply_target = null;
				renderComposerBar();
			}
			await store.client.sendMessage(room_id, content);
		};

		const onFilesSelected = async (event) => {
			const files = [...(event.target.files ?? [])];
			event.target.value = "";
			// Files over the Matrix limit belong to FLow Files: show the
			// deposit bar (expiry choice) instead of a doomed Matrix
			// upload. The Files server endpoint is not implemented yet,
			// so nothing is sent from this bar for now.
			const big_files = files.filter((file) => file.size > 256 * 1024 * 1024);
			const regular_files = files.filter((file) => file.size <= 256 * 1024 * 1024);

			if (big_files.length > 0) {
				pending_big_file = big_files[0];
				renderDepositText();
				if (deposit_bar) deposit_bar.hidden = false;
				if (big_files.length > 1) flashNote(`${big_files.length - 1} large file(s) skipped: FLow Files is not available yet`);
			}

			for (const file of regular_files) {
				try {
					flashNote(`Uploading ${file.name}…`);
					await uploadAndSend(file);
				} catch (error) {
					console.error("flow: upload failed", error);
					flashNote(`Upload failed: ${file.name}`);
				}
			}
		};

		const onAttachClick = () => file_input?.click();
		const onSendClick = () => void submitComposer();
		const onDepositBarClick = (event) => {
			const chip = event.target.closest(".files-deposit-chip");

			if (chip) {
				deposit_expiry_days = Number(chip.dataset.expiryDays) || 7;
				deposit_bar?.querySelectorAll(".files-deposit-chip").forEach((candidate) => candidate.classList.toggle("selected", candidate === chip));
				renderDepositText();
				return;
			}

			if (event.target.closest(".files-deposit-cancel")) {
				pending_big_file = null;
				if (deposit_bar) deposit_bar.hidden = true;
			}
		};

		const replyTo = (view) => {
			reply_target = {
				eventId: view.id,
				authorName: store.getUserView(room_id, view.authorId)?.name ?? view.authorId ?? "",
				text: view.redacted ? "Message removed" : (view.text.split("\n")[0] || view.file?.name || "")
			};
			edit_target = null;
			apply_editing_highlight(null);
			renderComposerBar();
			ensure_message_visible(view.id);
			composer?.focus();
		};

		const edit = (view) => {
			edit_target = { eventId: view.id };
			reply_target = null;
			apply_editing_highlight(view.id);
			editor.setComposerText(view.text);
			autoresize();
			renderComposerBar();
			ensure_message_visible(view.id);
			composer?.focus();
		};

		if (composer) {
			composer.disabled = false;
			composer.title = "";
			editor.setComposerPlaceholder(defaultPlaceholder());
		}

		composer_bar?.querySelector(".composer-bar-cancel")?.addEventListener("click", onComposerBarCancel);
		composer?.addEventListener("input", onComposerInput);
		composer?.addEventListener("keydown", onComposerKeydown);
		composer?.addEventListener("click", onComposerClick);
		composer?.addEventListener("paste", onComposerPaste);
		composer?.addEventListener("blur", onComposerBlur);
		attach_button?.addEventListener("click", onAttachClick);
		send_button?.addEventListener("click", onSendClick);
		deposit_bar?.addEventListener("click", onDepositBarClick);
		file_input?.addEventListener("change", onFilesSelected);

		const dispose = () => {
			disposed = true;
			clearTimeout(suggestions_timer);
			closeSuggestions();
			clearTimeout(note_timer);
			composer_bar?.querySelector(".composer-bar-cancel")?.removeEventListener("click", onComposerBarCancel);
			composer?.removeEventListener("input", onComposerInput);
			composer?.removeEventListener("keydown", onComposerKeydown);
			composer?.removeEventListener("click", onComposerClick);
			composer?.removeEventListener("paste", onComposerPaste);
			composer?.removeEventListener("blur", onComposerBlur);
			attach_button?.removeEventListener("click", onAttachClick);
			send_button?.removeEventListener("click", onSendClick);
			deposit_bar?.removeEventListener("click", onDepositBarClick);
			file_input?.removeEventListener("change", onFilesSelected);
			if (deposit_bar) deposit_bar.hidden = true;
			pending_big_file = null;
			apply_editing_highlight(null);
			if (composer_bar) {
				composer_bar.hidden = true;
				delete composer_bar.dataset.note;
			}
			if (edit_target && composer) {
				editor.setComposerText("");
				autoresize();
			}
		};
		Object.assign(this, { dispose, replyTo, edit, flashNote });
	}
}
