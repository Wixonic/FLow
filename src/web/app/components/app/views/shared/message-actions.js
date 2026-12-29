import { element } from "../../../../scripts/lib/element.js";
import { applyIcon } from "../../../../scripts/lib/icon.js";

const actionButton = (action, label, icon, fallback = label) => {
	const button = element("button", "message-action");
	button.type = "button";
	button.dataset.action = action;
	button.setAttribute("tooltip", label);
	button.setAttribute("tooltip-orientation", "top");
	button.setAttribute("aria-label", label);
	void applyIcon(button, icon, fallback);
	return button;
};

export const renderMessageActions = ({ can_edit, can_redact, can_report }) => {
	const actions = element("span", "message-actions");
	actions.append(actionButton("reply", "Reply", "share"));
	if (can_edit) actions.append(actionButton("edit", "Edit", "pencil"));
	if (can_redact) actions.append(actionButton("redact", "Redact", "trash"));
	if (can_report) actions.append(actionButton("report", "Report", "flag"));
	actions.append(element("span", "message-action-sep"), actionButton("react-picker", "Add reaction", "smiley", "React"));
	return actions;
};
