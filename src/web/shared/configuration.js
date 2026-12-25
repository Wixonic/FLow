const serverName = "flow.wixonic.fr";
// The desktop app is served from tauri://localhost, which is not a development origin.
const development = ["http:", "https:"].includes(globalThis.location?.protocol)
	&& ["localhost", "127.0.0.1", "[::1]"].includes(globalThis.location?.hostname);

export const configuration = Object.freeze({
	development,
	serverName,
	webUrl: development ? "http://127.0.0.1:2011" : `https://${serverName}`,
	identityWebUrl: development ? "http://127.0.0.1:2014" : `https://id.${serverName}`,
	identityApiUrl: development ? `http://${globalThis.location.hostname}:3075` : `https://api.${serverName}`
});
