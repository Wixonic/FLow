import { escapeHtml as esc, icon, mediaUrl } from "./embed-markup.js";

const miniAvatar = (account, extra_attrs = "") => {
	const cls = `eavmini${account.avatarClass ? ` ${account.avatarClass}` : ""}`;
	const avatar = mediaUrl(account.avatar);
	const content = avatar
		? `<img src="${esc(avatar)}" alt="" />`
		: account.initial ? esc(account.initial) : icon("user");
	const attrs = extra_attrs ? ` ${extra_attrs.trim()}` : "";
	return `<span class="${esc(cls)}"${attrs}>${content}</span>`;
};

const replaceUser = (text, profile_data) => String(text ?? "").replace(/\{\{USER\}\}/g, profile_data.displayName);

export const contactArticle = (profile_data, mode, extra_class = "") => {
	const accounts = profile_data.accounts?.length ? profile_data.accounts : [
		{ id: "none", name: "No account", handle: "Sent without a name", initial: "", avatarClass: "none", lastUsed: true }
	];
	const selected = accounts.find((account) => account.lastUsed) || accounts[0];
	const title = esc(replaceUser(mode === "route" ? profile_data.contact.routeTitle : profile_data.contact.fullTitle, profile_data));
	const description = esc(replaceUser(mode === "route" ? profile_data.contact.routeDescription : profile_data.contact.fullDescription, profile_data));
	const display_name = esc(profile_data.displayName);

	const options = accounts.map((account) => `<button class="eopt" type="button" role="option" aria-selected="${account === selected}" data-acc="${esc(account.id)}" data-name="${esc(account.name)}" data-handle="${esc(account.handle)}" data-initial="${esc(account.initial || "")}" data-av="${esc(account.avatarClass || "")}">
			${miniAvatar(account)}
			<span class="eopt-who"><b>${esc(account.name)}</b><span>${esc(account.handle)}</span></span>
			${account === selected ? `<span class="etag">LAST USED</span>` : ""}
			<span class="eopt-check">${icon("check")}</span>
		</button>`).join("");

	const classes = `${extra_class ? `${extra_class} ` : ""}econtact`;
	return `<article class="${esc(classes)}" data-contact data-account="${esc(selected.id)}">
		<div class="econtact-head form-head">
			<span class="ekick">CONTACT</span>
			<h3>${title}</h3>
			<p>${description}</p>
		</div>
		<div class="econtact-body">
			<div class="eacct">
				<span class="eacct-flabel">Send as</span>
				<button class="eacct-trigger" type="button" aria-haspopup="listbox" aria-expanded="false">
					${miniAvatar(selected, "data-acc-av")}
					<span class="eacct-who"><b data-acc-name>${esc(selected.name)}</b><span data-acc-handle>${esc(selected.handle)}</span></span>
					<span class="eacct-caret">${icon("caret-down")}</span>
				</button>
				<div class="eacct-menu" role="listbox" aria-label="Send as">${options}</div>
			</div>
			<label class="efield">
				<span class="flabel">Message</span>
				<textarea placeholder="Write your message…" maxlength="1000"></textarea>
				<span class="eerr" data-err>Write a message first.</span>
			</label>
			<div class="econtact-foot">
				<span class="epriv">${icon("lock")}Only ${display_name} reads this.</span>
				<div class="econtact-actions">
					<button class="ebtn ghost" type="button" data-resume>Resume conversation</button>
					<button class="ebtn primary" type="button" data-send>Send message</button>
				</div>
			</div>
		</div>
		<div class="eresume">
			<div class="econtact-head">
				<span class="ekick">RESUME CONVERSATION</span>
				<h3>Enter your follow-up code</h3>
				<p>This conversation is not saved in this browser. Enter the follow-up code you kept to reopen the thread.</p>
			</div>
			<label class="efield">
				<span class="flabel">Follow-up code</span>
				<input class="codeinput" type="text" placeholder="XXXX-XXXX" maxlength="9" autocomplete="off" spellcheck="false" data-code-input aria-label="Follow-up code" />
				<span class="eerr" data-code-err>Enter the code in the XXXX-XXXX format.</span>
			</label>
			<div class="econtact-actions">
				<button class="ebtn ghost" type="button" data-resume-cancel>Back</button>
				<button class="ebtn primary" type="button" data-resume-go>Resume</button>
			</div>
		</div>
		<div class="econtact-head conv-head">
			<span class="ekick">CONVERSATION</span>
			<h3>Your conversation with ${display_name}</h3>
			<p>${display_name}'s reply will appear in this private thread.</p>
		</div>
		<div class="econv" role="log" aria-live="polite">
			<div class="econv-thread" data-thread>
				<div class="emsg" data-first-msg>
					<div class="ebubble" data-thread-msg></div>
					<div class="emsg-who">${miniAvatar(selected, "data-thread-av")}<b data-thread-name>${esc(selected.name)}</b><span class="who-handle" data-thread-handle>${esc(selected.handle)}</span></div>
				</div>
				<div class="esys">
					<span class="esys-label">Follow-up code</span>
					<div class="ecodeline">
						<b data-code>7H2K-9QMD</b>
						<button class="ecopy" type="button" data-copy aria-label="Copy follow-up code">
							${icon("copy", "ico-copy")}
							${icon("check", "ico-check")}
						</button>
					</div>
					<span class="esys-note">Only you can see this. Kept for this session; save it to this browser to come back later.</span>
					<button class="esave" type="button" data-persist aria-pressed="false">${icon("check")}<span>Save to this browser</span></button>
				</div>
				<div class="eaccepted" data-accepted-line hidden>${icon("check")}<span>${display_name} accepted your message</span></div>
			</div>
			<div class="econv-lock" data-lock>
				${icon("lock")}
				<span class="locktext">You can write again once ${display_name} accepts this message.</span>
			</div>
			<div class="ecomposer" data-composer hidden>
				<input type="text" placeholder="Write another message…" data-reply-input aria-label="Write another message" autocomplete="off" />
				<button class="ebtn primary" type="button" data-reply-send>Send</button>
			</div>
		</div>
	</article>`;
};
