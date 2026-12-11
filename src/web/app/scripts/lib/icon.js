export class IconCollection extends Map {
	async fetch(name) {
		try {
			const response = await fetch(`/app/assets/icon/${name}.svg`);
			if (!response.ok) return "";
			return await response.text();
		} catch (error) {
			console.error(`Failed to fetch icon: ${name}`, error);
			return "";
		}
	}

	async get(name) {
		if (!this.has(name)) this.set(name, this.fetch(name));
		return await super.get(name);
	}
};

export const icons = new IconCollection();

export const getIcon = async (name) => {
	return await icons.get(name);
};