export class StorageStore {
	constructor(area = "localStorage") {
		this.area = area;
	}

	getStorage() {
		try {
			return globalThis[this.area] ?? null;
		} catch {
			return null;
		}
	}

	getItem(key) {
		try {
			return this.getStorage()?.getItem(key) ?? null;
		} catch {
			return null;
		}
	}

	setItem(key, value) {
		try {
			const storage = this.getStorage();
			if (!storage) return false;
			storage.setItem(key, String(value));
			return true;
		} catch {
			return false;
		}
	}

	removeItem(key) {
		try {
			const storage = this.getStorage();
			if (!storage) return false;
			storage.removeItem(key);
			return true;
		} catch {
			return false;
		}
	}

	getJson(key, fallback = null) {
		const raw_value = this.getItem(key);
		if (raw_value === null) return fallback;
		try {
			return JSON.parse(raw_value);
		} catch {
			return fallback;
		}
	}

	setJson(key, value) {
		try {
			return this.setItem(key, JSON.stringify(value));
		} catch {
			return false;
		}
	}
}

export const local_storage = new StorageStore("localStorage");
export const session_storage = new StorageStore("sessionStorage");
