(() => {
	"use strict";

	const $ = (selector, root = document) => root.querySelector(selector);
	const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

	/* ------------------------------------------------------------------ */
	/* 01 — Auth states                                                    */
	/* ------------------------------------------------------------------ */

	const authStage = $("#authStage");

	const setAuthState = (state) => {
		if (!authStage) return;
		$$("[data-auth-state]", authStage).forEach((button) => {
			button.classList.toggle("is-active", button.dataset.authState === state);
		});
		$$("[data-auth-panel]", authStage).forEach((panel) => {
			panel.classList.toggle("is-active", panel.dataset.authPanel === state);
		});
	};

	document.addEventListener("click", (event) => {
		const stateButton = event.target.closest("[data-auth-state]");
		if (stateButton) {
			setAuthState(stateButton.dataset.authState);
			return;
		}

		const jump = event.target.closest("[data-auth-jump]");
		if (jump) {
			event.preventDefault();
			setAuthState(jump.dataset.authJump);
		}
	});

	/* ------------------------------------------------------------------ */
	/* 02 — Account center tabs + live profile                             */
	/* ------------------------------------------------------------------ */

	const setAccountTab = (tab) => {
		$$("[data-account-tab]").forEach((button) => {
			button.classList.toggle("is-active", button.dataset.accountTab === tab);
		});
		$$("[data-account-panel]").forEach((panel) => {
			panel.classList.toggle("is-active", panel.dataset.accountPanel === tab);
		});
	};

	$$("[data-account-tab]").forEach((button) => {
		button.addEventListener("click", () => setAccountTab(button.dataset.accountTab));
	});

	const nameInput = $("[data-profile-name]");
	const bioInput = $("[data-profile-bio]");
	const bioCount = $("[data-bio-count]");

	const syncProfile = () => {
		const name = (nameInput?.value ?? "").trim();
		const bio = (bioInput?.value ?? "").trim();
		const safeName = name || "Your name";
		const safeBio = bio || "No bio yet.";

		$$("[data-profile-name-out]").forEach((node) => {
			node.textContent = safeName;
		});
		$$("[data-profile-bio-out]").forEach((node) => {
			node.textContent = safeBio;
		});
		$$("[data-profile-avatar]").forEach((node) => {
			node.textContent = safeName.charAt(0).toUpperCase();
		});
		if (bioCount) bioCount.textContent = String((bioInput?.value ?? "").length);
	};

	nameInput?.addEventListener("input", syncProfile);
	bioInput?.addEventListener("input", syncProfile);
	syncProfile();

	/* Public page toggle inside the account center */
	const pubToggle = $("#pubToggle");
	const pubToggleLabel = $("#pubToggleLabel");
	const pubPreview = $("#pubPreview");

	const syncPubToggle = () => {
		if (!pubToggle) return;
		const on = pubToggle.checked;
		if (pubToggleLabel) pubToggleLabel.textContent = on ? "On" : "Off";
		if (pubPreview) pubPreview.classList.toggle("is-off", !on);
	};

	pubToggle?.addEventListener("change", () => {
		syncPubToggle();
		setPublicMode(pubToggle.checked ? "on" : "off");
	});

	/* ------------------------------------------------------------------ */
	/* 03 — FLow Web : account switcher, compare mode, add account         */
	/* ------------------------------------------------------------------ */

	const webApp = $("#webApp");
	const acctTrigger = $("#acctTrigger");
	const acctSwitcher = $("#acctSwitcher");
	const youPanel = $("#youPanel");
	const presenceBtn = $("#presenceBtn");
	const presenceMenu = $("#presenceMenu");
	const presenceLabel = $("#ypStatusLabel");
	const presenceDot = $("#ypStatusDot");
	const switchAccountBtn = $("#switchAccountBtn");
	const trigMx = $("#trigMx");
	const ypMx = $("#ypMx");
	const linkModal = $("#linkModal");

	const closeSubmenu = () => {
		acctSwitcher?.classList.remove("is-open");
		switchAccountBtn?.setAttribute("aria-expanded", "false");
		presenceMenu?.classList.remove("is-open");
		presenceBtn?.setAttribute("aria-expanded", "false");
	};

	const closeSwitcher = () => {
		youPanel?.classList.remove("is-open");
		acctTrigger?.setAttribute("aria-expanded", "false");
		closeSubmenu();
	};

	const openPanel = () => {
		youPanel?.classList.add("is-open");
		acctTrigger?.setAttribute("aria-expanded", "true");
		closeSubmenu();
	};

	acctTrigger?.addEventListener("click", (event) => {
		event.stopPropagation();
		if (youPanel?.classList.contains("is-open")) closeSwitcher();
		else openPanel();
	});

	switchAccountBtn?.addEventListener("click", (event) => {
		event.stopPropagation();
		const open = !acctSwitcher?.classList.contains("is-open");
		presenceMenu?.classList.remove("is-open");
		presenceBtn?.setAttribute("aria-expanded", "false");
		acctSwitcher?.classList.toggle("is-open", open);
		switchAccountBtn.setAttribute("aria-expanded", open ? "true" : "false");
	});

	presenceBtn?.addEventListener("click", (event) => {
		event.stopPropagation();
		const open = !presenceMenu?.classList.contains("is-open");
		acctSwitcher?.classList.remove("is-open");
		switchAccountBtn?.setAttribute("aria-expanded", "false");
		presenceMenu?.classList.toggle("is-open", open);
		presenceBtn.setAttribute("aria-expanded", open ? "true" : "false");
	});

	$$(".pm-row", presenceMenu ?? document).forEach((row) => {
		row.addEventListener("click", (event) => {
			event.stopPropagation();
			$$(".pm-row", presenceMenu ?? document).forEach((item) => item.classList.toggle("is-active", item === row));
			if (presenceLabel) presenceLabel.textContent = row.dataset.status ?? "Online";
			if (presenceDot) presenceDot.style.background = row.dataset.color ?? "#3fb950";
			presenceMenu?.classList.remove("is-open");
			presenceBtn?.setAttribute("aria-expanded", "false");
		});
	});

	document.addEventListener("click", (event) => {
		if (
			youPanel?.contains(event.target) ||
			acctTrigger?.contains(event.target) ||
			acctSwitcher?.contains(event.target) ||
			presenceMenu?.contains(event.target) ||
			event.target.closest("#linkModal")
		) return;
		closeSwitcher();
	});

	const selectAccount = (row) => {
		if (!acctSwitcher || !row) return;
		$$(".sw-row", acctSwitcher).forEach((item) => {
			const active = item === row;
			item.classList.toggle("is-active", active);
			item.setAttribute("aria-checked", active ? "true" : "false");
		});
		const mx = row.dataset.mx ?? "";
		if (trigMx) trigMx.textContent = mx;
		if (ypMx) ypMx.textContent = mx;
	};

	$$(".sw-row", acctSwitcher ?? document).forEach((row) => {
		row.addEventListener("click", () => {
			selectAccount(row);
			closeSwitcher();
		});
	});

	/* Compare FLow Web overlay vs native Matrix client */
	const compareButtons = $$("[data-compare]");
	const setCompareMode = (mode) => {
		compareButtons.forEach((button) => {
			button.classList.toggle("is-active", button.dataset.compare === mode);
		});
		webApp?.classList.toggle("is-native-mode", mode === "native");
	};

	compareButtons.forEach((button) => {
		button.addEventListener("click", () => setCompareMode(button.dataset.compare));
	});

	/* Add Matrix account modal */
	const stepDots = $$("[data-step-dot]", linkModal ?? document);
	const linkPanes = $$("[data-link-pane]", linkModal ?? document);
	let selectedHomeserver = "mozilla.org";

	const setLinkStep = (step) => {
		const activeStep = Number(step);
		stepDots.forEach((dot) => {
			const dotStep = Number(dot.dataset.stepDot);
			dot.classList.toggle("is-active", dotStep === activeStep);
			dot.classList.toggle("is-done", dotStep < activeStep);
		});
		linkPanes.forEach((pane) => {
			pane.classList.toggle("is-active", Number(pane.dataset.linkPane) === activeStep);
		});
	};

	const openLinkModal = () => {
		if (!linkModal) return;
		closeSwitcher();
		linkModal.classList.add("is-open");
		linkModal.setAttribute("aria-hidden", "false");
		setLinkStep(1);
	};

	const closeLinkModal = () => {
		if (!linkModal) return;
		linkModal.classList.remove("is-open");
		linkModal.setAttribute("aria-hidden", "true");
	};

	$("#openLinkModal")?.addEventListener("click", openLinkModal);
	$("#closeLinkModal")?.addEventListener("click", closeLinkModal);
	$("#cancelLinkModal")?.addEventListener("click", closeLinkModal);
	$$("[data-open-link-modal]").forEach((button) => {
		button.addEventListener("click", (event) => {
			event.preventDefault();
			$("#flow-web")?.scrollIntoView({ behavior: "auto", block: "start" });
			openLinkModal();
		});
	});

	linkModal?.addEventListener("click", (event) => {
		if (event.target === linkModal) closeLinkModal();
	});

	$$("[data-hs-option]", linkModal ?? document).forEach((option) => {
		option.addEventListener("click", () => {
			selectedHomeserver = option.dataset.hsOption ?? "mozilla.org";
			$$("[data-hs-option]", linkModal ?? document).forEach((item) => {
				item.classList.toggle("is-selected", item === option);
			});
			$$("[data-hs-label]", linkModal ?? document).forEach((label) => {
				label.textContent = selectedHomeserver;
			});
		});
	});

	$$("[data-link-next]", linkModal ?? document).forEach((button) => {
		button.addEventListener("click", () => setLinkStep(button.dataset.linkNext));
	});
	$$("[data-link-back]", linkModal ?? document).forEach((button) => {
		button.addEventListener("click", () => setLinkStep(button.dataset.linkBack));
	});

	$$("[data-link-done]", linkModal ?? document).forEach((button) => {
		button.addEventListener("click", () => {
			const newRow = $("[data-new-account]", acctSwitcher ?? document);
			if (newRow) {
				newRow.removeAttribute("hidden");
				selectAccount(newRow);
			}
			closeLinkModal();
		});
	});

	/* ------------------------------------------------------------------ */
	/* 04 — Public page states                                             */
	/* ------------------------------------------------------------------ */

	const publicModeButtons = $$("[data-public-mode]");
	const publicViews = $$("[data-public-view]");
	const publicUrls = $$("[data-public-url]");

	function setPublicMode(mode) {
		publicModeButtons.forEach((button) => {
			button.classList.toggle("is-active", button.dataset.publicMode === mode);
		});
		const hidden = mode !== "on";
		publicViews.forEach((view) => view.classList.toggle("is-404", hidden));
		const url = mode === "unknown"
			? "flow.wixonic.fr/user/not-a-handle"
			: "flow.wixonic.fr/user/wixonic";
		publicUrls.forEach((node) => {
			node.textContent = url;
		});
	}

	publicModeButtons.forEach((button) => {
		button.addEventListener("click", () => setPublicMode(button.dataset.publicMode));
	});

	/* ------------------------------------------------------------------ */
	/* Keyboard                                                             */
	/* ------------------------------------------------------------------ */

	document.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		closeLinkModal();
		closeSwitcher();
	});

	/* Initial state */
	syncPubToggle();
})();
