// Desktop build: bundles the shared web client (src/web/app) into dist/
// for Tauri (frontendDist), mirroring Mercury's build.mjs.
//
// Layout inside dist/ deliberately mimics the deployed web root so the
// absolute asset URLs already used by the web client resolve unchanged
// under Tauri's asset protocol:
//   index.html                 (auth + app shells inlined, no templating)
//   app/main.js, app/main.css  (esbuild bundle of src/web/app)
//   app/assets/                (icons, background — copied verbatim)
//   app/pkg/*.wasm             (rust-crypto WASM from node_modules)
//   version.json               (per-file sha256 manifest; the seam for a
//                               future download-once mirror updater)
import esbuild from "esbuild";
import { createHash } from "crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { createServer } from "http";
import { dirname, extname, join, relative, resolve } from "path";
import { fileURLToPath } from "url";

const __dirname = fileURLToPath(new URL(".", import.meta.url));
const webApp = resolve(__dirname, "../web/app");
const distribution = resolve(__dirname, "dist");
const pkgDir = resolve(__dirname, "package.json");
const version = JSON.parse(readFileSync(pkgDir, "utf8")).version ?? "0.0.0";

const assembleIndex = () => {
	const auth = readFileSync(resolve(webApp, "components/auth/auth.html"), "utf8");
	const roomView = readFileSync(resolve(webApp, "components/app/views/shared/room-view.html"), "utf8");
	const app = readFileSync(resolve(webApp, "components/app/app.html"), "utf8")
		.replace(/\{% include ".*room-view\.html" %\}/, roomView);
	return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>FLow</title>
<link rel="stylesheet" href="/app/main.css" />
</head>
<body>
<div class="flow-app" id="app">
${auth}
${app}
</div>
<script type="module" src="/app/main.js"></script>
</body>
</html>
`;
};

const walkFiles = (dir, base = dir) => {
	const files = [];
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry);
		if (statSync(path).isDirectory()) files.push(...walkFiles(path, base));
		else files.push(relative(base, path));
	}
	return files;
};

const writeManifest = () => {
	const files = {};
	for (const relativePath of walkFiles(distribution).sort()) {
		if (relativePath === "version.json") continue;
		const bytes = readFileSync(join(distribution, relativePath));
		files[relativePath] = { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length };
	}
	writeFileSync(resolve(distribution, "version.json"), JSON.stringify({ version, files }, null, "\t"));
};

const build = async () => {
	rmSync(distribution, { recursive: true, force: true });
	mkdirSync(resolve(distribution, "app/pkg"), { recursive: true });

	writeFileSync(resolve(distribution, "index.html"), assembleIndex());
	cpSync(resolve(webApp, "assets"), resolve(distribution, "app/assets"), { recursive: true });

	const wasmSource = resolve(__dirname, "../node_modules/@matrix-org/matrix-sdk-crypto-wasm/pkg/matrix_sdk_crypto_wasm_bg.wasm");
	if (!existsSync(wasmSource)) throw new Error(`rust-crypto WASM not found at ${wasmSource} — run npm install in src/ first`);
	cpSync(wasmSource, resolve(distribution, "app/pkg/matrix_sdk_crypto_wasm_bg.wasm"));

	await esbuild.build({
		bundle: true,
		platform: "browser",
		target: "es2020",
		format: "esm",
		splitting: true,
		entryPoints: [
			{ in: resolve(webApp, "main.js"), out: "main" },
			{ in: resolve(webApp, "main.css"), out: "main" }
		],
		outdir: resolve(distribution, "app")
	});

	writeManifest();
	console.log("✓ Build complete →", distribution);
};

const mimeTypes = {
	".html": "text/html; charset=utf-8",
	".js": "application/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".png": "image/png",
	".jpg": "image/jpeg",
	".webp": "image/webp",
	".svg": "image/svg+xml",
	".ico": "image/x-icon",
	".json": "application/json",
	".woff2": "font/woff2",
	".wasm": "application/wasm"
};

const serve = async () => {
	await build();
	const server = createServer((req, res) => {
		try {
			const { pathname } = new URL(req.url ?? "/", "http://localhost");
			let filePath = resolve(distribution, pathname.replace(/^\//, ""));
			if (statSync(filePath).isDirectory()) filePath = join(filePath, "index.html");
			res.writeHead(200, { "Content-Type": mimeTypes[extname(filePath)] ?? "application/octet-stream" });
			res.end(readFileSync(filePath));
		} catch {
			res.writeHead(404);
			res.end("Not found");
		}
	});
	server.listen(1420, "127.0.0.1", () => console.log("✓ Dev server running → http://localhost:1420"));
};

if (process.argv[2] === "--serve") serve();
else build();
