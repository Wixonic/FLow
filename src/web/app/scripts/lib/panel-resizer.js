import { element } from "./element.js";

export class PanelResizer {
	constructor({ panel_element, class_name, dragging_element, dragging_class, css_variable, media_query, compute_width, on_resize_end }) {
		this.panel_element = panel_element;
		this.class_name = class_name;
		this.dragging_element = dragging_element;
		this.dragging_class = dragging_class;
		this.css_variable = css_variable;
		this.media_query = media_query;
		this.compute_width = compute_width;
		this.on_resize_end = on_resize_end;
		this.resizer_element = this.buildHandle();
	}

	buildHandle() {
		const resizer_element = element("span", `panel-resizer ${this.class_name}`);
		resizer_element.setAttribute("aria-hidden", "true");
		resizer_element.addEventListener("pointerdown", (event) => this.handlePointerDown(event));
		return resizer_element;
	}

	handlePointerDown(event) {
		if (!event.isPrimary || event.button !== 0 || !window.matchMedia(this.media_query).matches) return;
		event.preventDefault();
		const start_x = event.clientX;
		const start_width = this.panel_element.getBoundingClientRect().width;
		const app_root = this.panel_element.closest(".flow-app");
		const context = { start_x, start_width, panel_element: this.panel_element, app_root };

		this.dragging_element.classList.add(this.dragging_class);
		const handlePointerMove = (move_event) => {
			if (move_event.pointerId !== event.pointerId || !this.resizer_element.isConnected) return;
			const next_width = this.compute_width(move_event, context);
			app_root?.style.setProperty(this.css_variable, `${next_width}px`);
		};
		const handlePointerEnd = (end_event) => {
			if (end_event.pointerId !== event.pointerId) return;
			document.removeEventListener("pointermove", handlePointerMove);
			document.removeEventListener("pointerup", handlePointerEnd);
			document.removeEventListener("pointercancel", handlePointerEnd);
			this.dragging_element.classList.remove(this.dragging_class);
			this.on_resize_end?.(app_root?.style.getPropertyValue(this.css_variable) ?? "");
		};
		document.addEventListener("pointermove", handlePointerMove);
		document.addEventListener("pointerup", handlePointerEnd);
		document.addEventListener("pointercancel", handlePointerEnd);
	}

	getElement() {
		return this.resizer_element;
	}
}
