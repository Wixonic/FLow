import { SELF, spaces, state } from "../../scripts/data.js";

import { getIcon } from "../../scripts/lib/icon.js";

import { hueOf } from "./views/shared/user.js";
import { renderDirectMessages } from "./views/direct-messages/direct-messages.js";
import { renderSpace } from "./views/space/space.js";

let currentCleanup = null;

const showView = async (render) => {
	currentCleanup?.();
	currentCleanup = null;

	const response = await render();
	if (response?.title) {
		const location = document.querySelector("header.titlebar .location");
		if (location) location.textContent = response.title;
	}
	currentCleanup = response?.cleanup ?? null;
};

export const renderApp = (container, { client, session, onLogout } = {}) => {
	const main = container.querySelector("main");
	const spacesContainer = container.querySelector(".sidebar .spaces");
	const directMessagesButton = container.querySelector("#direct-messages");
	const logoutButton = container.querySelector("#logout");

	container.querySelectorAll("[data-icon]").forEach((element) => {
		getIcon(element.dataset.icon).then((svg) => { element.innerHTML = svg; });
	});

	const displayUserId = session?.userId ?? SELF;
	const localpart = displayUserId.replace(/^@/, "").split(":")[0];

	const selfAvatar = container.querySelector("#self-avatar");
	if (selfAvatar) {
		selfAvatar.style.background = `hsl(${hueOf(displayUserId)} 45% 40%)`;
		selfAvatar.textContent = (localpart[0] ?? "?").toUpperCase();
	}

	if (session) {
		const selfName = container.querySelector("#self-name");
		if (selfName) selfName.textContent = localpart;

		const selfStatus = container.querySelector("#self-status");
		if (selfStatus) selfStatus.textContent = displayUserId;

		const connectionState = container.querySelector("#connection-state span");
		if (connectionState) {
			try {
				connectionState.textContent = new URL(session.baseUrl).host;
			} catch {
				connectionState.textContent = session.baseUrl;
			}
		}
	}

	const handleLogoutClick = () => onLogout?.(client);
	logoutButton?.addEventListener("click", handleLogoutClick);

	const renderRail = () => {
		spacesContainer.innerHTML = "";
		directMessagesButton.classList.toggle("selected", state.view === "dm");

		for (const space of spaces) {
			const button = document.createElement("button");
			button.classList.add("space");
			if (state.view === "space" && state.spaceId === space.id) button.classList.add("selected");
			button.setAttribute("tooltip", space.name);
			button.setAttribute("aria-label", space.name);

			const initials = document.createElement("span");
			initials.classList.add("icon");
			initials.textContent = space.initials;
			button.append(initials);

			button.addEventListener("click", async () => {
				await showView(() => renderSpace(main, space));
				renderRail();
			});
			spacesContainer.append(button);
		}
	};

	const handleDirectMessagesClick = async () => {
		await showView(() => renderDirectMessages(main));
		renderRail();
	};
	directMessagesButton.addEventListener("click", handleDirectMessagesClick);

	// Create Space / Explore Rooms / Settings have no views yet (same dead ends Mercury shipped) — tooltips only, deliberately unwired.

	renderRail();
	showView(() => renderSpace(main, spaces[0]));

	return () => {
		directMessagesButton.removeEventListener("click", handleDirectMessagesClick);
		logoutButton?.removeEventListener("click", handleLogoutClick);
		currentCleanup?.();
		currentCleanup = null;
	};
};