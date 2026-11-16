import { logger, type Logger } from "../../shared/logger.ts";

export class BaseComponent {
	protected logger: Logger;

	constructor(inheritedLogger?: Logger) {
		this.logger = inheritedLogger ?? logger;
	};
};