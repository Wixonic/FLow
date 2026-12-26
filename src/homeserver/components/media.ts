import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, open, readFile, readdir, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import { ErrorCode } from "../../shared/error.ts";
import { logger, type Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
import { Network } from "../lib/network.ts";
import { ErrorResponse } from "../lib/route.ts";

export interface MediaRow {
	media_identifier: string;
	content_hash: string;
	content_type: string;
	size: number;
	filename: string | null;
	uploader: string;
	created_at: number;
	width: number | null;
	height: number | null;
	deleted_at: number | null;
};

export interface MediaThumbnailRow {
	media_identifier: string;
	width: number;
	height: number;
	method: string;
	content_type: string;
	path: string;
	size: number;
};

interface RemoteMediaMetadata {
	content_type: string;
	filename: string | null;
	size: number;
};

export interface MediaUploadOptions {
	uploader: string;
	filename: string | null;
	declaredContentType: string;
	declaredLength?: number;
	body: ReadableStream<Uint8Array> | null;
	// Called with the SHA-256 of the raw written body, before any processing or storage.
	onBodyWritten?: (bodySha256Hex: string) => void | Promise<void>;
};

export interface MediaUploadResult {
	mediaIdentifier: string;
	contentUri: string;
	contentType: string;
};

export interface MediaDimensions {
	width: number;
	height: number;
};

interface SniffResult {
	contentType: string;
	isImage: boolean;
	isOpaque: boolean;
	isSvg: boolean;
};

interface ProcessedImage {
	path: string;
	dimensions: MediaDimensions | undefined;
};

interface RetentionStateRow {
	room_identifier: string;
	content: string;
};

interface ExpiredEventRow {
	event_identifier: string;
	room_identifier: string;
	origin_server_ts: number;
	content: string;
};

interface ReferencingEventRow {
	event_identifier: string;
	room_identifier: string;
	origin_server_ts: number;
};

const mediaIdentifierPattern = /^[A-Za-z0-9_-]{1,128}$/;
const declaredContentTypePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
const mxcPattern = /mxc:\/\/([^/\s"\\]+)\/([A-Za-z0-9_-]+)/g;
const execFileAsync = promisify(execFile);

const processableImageTypes = new Set([
	"image/avif",
	"image/bmp",
	"image/gif",
	"image/heic",
	"image/heif",
	"image/jpeg",
	"image/png",
	"image/tiff",
	"image/webp"
]);

const extensionByContentType: Readonly<Record<string, string>> = Object.freeze({
	"image/avif": "avif",
	"image/bmp": "bmp",
	"image/gif": "gif",
	"image/heic": "heic",
	"image/heif": "heif",
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/tiff": "tiff",
	"image/webp": "webp"
});

const thumbnailExtensionByContentType: Readonly<Record<string, string>> = Object.freeze({
	"image/avif": "jpg",
	"image/bmp": "jpg",
	// Animated formats keep their format so the animation survives
	// thumbnailing (composited via -coalesce, see generateThumbnail);
	// every other format collapses to a single still frame.
	"image/gif": "gif",
	"image/heic": "jpg",
	"image/heif": "jpg",
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/tiff": "jpg",
	"image/webp": "webp"
});

const thumbnailContentTypeByExtension: Readonly<Record<string, string>> = Object.freeze({
	"gif": "image/gif",
	"jpg": "image/jpeg",
	"png": "image/png",
	"webp": "image/webp"
});

const mediaLogger = logger.clone("[Media]");

export class Media {
	private static readonly storageDirectory = path.resolve(
		import.meta.dirname,
		"../../..",
		configuration.storage.directory,
		"media"
	);

	private static readonly temporaryDirectory = path.join(Media.storageDirectory, "temporary");

	private static readonly remoteCacheDirectory = path.join(Media.storageDirectory, "remote");

	private static readonly imagemagickConfigurationDirectory = path.resolve(import.meta.dirname, "../imagemagick");

	private static runningJobs = 0;

	private static readonly waitingJobs: Array<() => void> = [];

	private static readonly thumbnailJobs = new Map<string, Promise<MediaThumbnailRow | undefined>>();

	static async upload(options: MediaUploadOptions): Promise<MediaUploadResult> {
		await mkdir(Media.temporaryDirectory, { recursive: true });
		await mkdir(Media.storageDirectory, { recursive: true });

		if (options.declaredLength !== undefined && options.declaredLength > configuration.media.maximumUploadBytes) throw new ErrorResponse("The media file is too large.", {
			errcode: ErrorCode.TooLarge
		});

		const temporaryPath = path.join(Media.temporaryDirectory, Media.randomIdentifier());
		let activePath: string | undefined = temporaryPath;
		let processedPath: string | undefined;

		try {
			await Media.writeBody(options.body, temporaryPath);
			await options.onBodyWritten?.(await Media.hashFile(temporaryPath));

			const head = await Media.readHead(temporaryPath);
			const sniffed = Media.sniff(head, options.declaredContentType);

			if (sniffed.isSvg) throw new ErrorResponse("SVG media is not supported.", {
				errcode: ErrorCode.Forbidden
			});

			let dimensions: MediaDimensions | undefined;
			let contentType = sniffed.contentType;

			if (sniffed.isImage && !sniffed.isOpaque && processableImageTypes.has(contentType)) {
				const sourceDimensions = await Media.identify(temporaryPath);

				if (sourceDimensions && sourceDimensions.width * sourceDimensions.height > configuration.media.maximumImagePixels) throw new ErrorResponse("The image has too many pixels.", {
					errcode: ErrorCode.TooLarge
				});

				const processed = await Media.processImage(temporaryPath, contentType);

				if (processed) {
					processedPath = processed.path;
					activePath = processed.path;
					dimensions = processed.dimensions ?? sourceDimensions;
				} else {
					dimensions = sourceDimensions;
				}
			} else if (sniffed.isImage && !sniffed.isOpaque) {
				dimensions = await Media.identify(temporaryPath);
				contentType = sniffed.contentType;

				if (dimensions && dimensions.width * dimensions.height > configuration.media.maximumImagePixels) throw new ErrorResponse("The image has too many pixels.", {
					errcode: ErrorCode.TooLarge
				});
			}

			const mediaIdentifier = Media.randomIdentifier();
			const finalPath = Media.pathFor(mediaIdentifier);
			const contentHash = await Media.hashFile(activePath);
			const finalSize = (await stat(activePath)).size;

			await mkdir(path.dirname(finalPath), { recursive: true });

			let stored = false;

			if (!sniffed.isOpaque) {
				const existing = Media.findByContentHash(contentHash, contentType);

				if (existing) {
					try {
						await link(Media.pathFor(existing.media_identifier), finalPath);
						stored = true;
					} catch {
						// Fall back to a regular move below.
					}
				}
			}

			if (!stored) {
				await rename(activePath, finalPath);
				activePath = undefined;
			}

			const createdAt = Date.now();

			try {
				database.connection.prepare(`
					INSERT INTO media (media_identifier, content_hash, content_type, size, filename, uploader, created_at, width, height, deleted_at)
					VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
				`).run(
					mediaIdentifier,
					contentHash,
					contentType,
					finalSize,
					options.filename,
					options.uploader,
					createdAt,
					dimensions?.width ?? null,
					dimensions?.height ?? null
				);
			} catch (error) {
				await Media.unlinkIfPresent(finalPath);
				throw error;
			}

			mediaLogger.debug(`Stored media "${mediaIdentifier}" (${contentType}, ${finalSize} bytes).`);

			return {
				mediaIdentifier,
				contentUri: `mxc://${configuration.server.name}/${mediaIdentifier}`,
				contentType
			};
		} finally {
			if (activePath !== undefined) await Media.unlinkIfPresent(activePath);
			if (processedPath !== undefined && processedPath !== activePath) await Media.unlinkIfPresent(processedPath);
			await Media.unlinkIfPresent(temporaryPath);
		}
	};

	static find(serverName: string, mediaIdentifier: string): MediaRow | undefined {
		if (serverName.toLowerCase() !== configuration.server.name || !mediaIdentifierPattern.test(mediaIdentifier)) return undefined;

		const row = database.connection.prepare(`
			SELECT media_identifier, content_hash, content_type, size, filename, uploader, created_at, width, height, deleted_at
			FROM media
			WHERE media_identifier = ?
		`).get(mediaIdentifier) as unknown as MediaRow | undefined;

		if (!row || row.deleted_at !== null) return undefined;

		return row;
	};

	static require(serverName: string, mediaIdentifier: string): MediaRow {
		const media = Media.find(serverName, mediaIdentifier);

		if (!media) throw new ErrorResponse("Media not found.", {
			errcode: ErrorCode.NotFound
		});

		return media;
	};

	static pathFor(mediaIdentifier: string): string {
		if (!mediaIdentifierPattern.test(mediaIdentifier)) throw new Error("Invalid media identifier.");

		return path.join(Media.storageDirectory, mediaIdentifier.slice(0, 2), mediaIdentifier);
	};

	static isImage(media: MediaRow): boolean {
		return media.content_type.startsWith("image/") && media.content_type !== "image/svg+xml";
	};

	static isEncrypted(media: MediaRow): boolean {
		return media.content_type === "application/octet-stream";
	};

	static parseThumbnailQuery(url: URL): { width: number; height: number; method: "scale" | "crop" } {
		const readDimension = (name: string, maximum: number): number => {
			const raw = url.searchParams.get(name);

			if (raw === null || !/^[1-9]\d*$/.test(raw)) throw new ErrorResponse(`The ${name} parameter must be a positive integer.`, {
				errcode: ErrorCode.InvalidParameter
			});

			const parsed = Number(raw);

			if (!Number.isSafeInteger(parsed) || parsed > maximum) throw new ErrorResponse(`The ${name} parameter must be between 1 and ${maximum}.`, {
				errcode: ErrorCode.InvalidParameter
			});

			return parsed;
		};
		const method = url.searchParams.get("method");

		if (method !== null && method !== "scale" && method !== "crop") throw new ErrorResponse("The method parameter must be \"scale\" or \"crop\".", {
			errcode: ErrorCode.InvalidParameter
		});

		return {
			width: readDimension("width", configuration.media.thumbnail.maximumWidth),
			height: readDimension("height", configuration.media.thumbnail.maximumHeight),
			method: method ?? "scale"
		};
	};

	static async response(media: MediaRow, rangeHeader?: string | null, filenameOverride?: string): Promise<Response> {
		const filePath = Media.pathFor(media.media_identifier);
		const filename = Media.filenameOverride(filenameOverride) ?? media.filename ?? media.media_identifier;

		return Media.serveFile(filePath, media.content_type, filename, rangeHeader);
	};

	private static filenameOverride(value: string | undefined): string | null {
		if (value === undefined) return null;

		try {
			return Media.validateFilename(value);
		} catch {
			return null;
		}
	};

	private static async serveFile(filePath: string, contentType: string, filename: string, rangeHeader?: string | null): Promise<Response> {
		let fileSize: number;

		try {
			fileSize = (await stat(filePath)).size;
		} catch {
			throw new ErrorResponse("Media not found.", {
				errcode: ErrorCode.NotFound
			});
		}

		const range = Media.parseRange(rangeHeader, fileSize);

		if (range === "unsatisfiable") {
			return new Response(null, {
				status: 416,
				headers: {
					"Accept-Ranges": "bytes",
					"Content-Range": `bytes */${fileSize}`
				}
			});
		}

		const start = range?.start ?? 0;
		const end = range?.end ?? fileSize - 1;

		const headers = new Headers({
			"Accept-Ranges": "bytes",
			"Cache-Control": "private, max-age=31536000, immutable",
			"Content-Disposition": Media.contentDispositionFor(filename, contentType),
			"Content-Length": String(Math.max(0, end - start + 1)),
			"Content-Security-Policy": "sandbox",
			"Content-Type": contentType,
			"X-Content-Type-Options": "nosniff"
		});

		if (range !== null) headers.set("Content-Range", `bytes ${start}-${end}/${fileSize}`);

		const stream = Readable.toWeb(createReadStream(filePath, end >= start ? { start, end } : undefined)) as unknown as ReadableStream<Uint8Array>;

		return new Response(stream, {
			headers,
			status: range === null ? 200 : 206
		});
	};

	private static parseRange(rangeHeader: string | null | undefined, fileSize: number): { start: number; end: number } | "unsatisfiable" | null {
		if (!rangeHeader) return null;

		// Only a single range is honoured; anything else (multi-range,
		// malformed) is ignored and the full body is served, per RFC 9110.
		const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());

		if (!match) return null;

		const [, startText, endText] = match;

		if (startText === "" && endText === "") return null;
		if (fileSize === 0) return "unsatisfiable";

		if (startText === "") {
			const suffixLength = Number(endText);

			if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;

			return {
				start: Math.max(0, fileSize - suffixLength),
				end: fileSize - 1
			};
		}

		const start = Number(startText);

		if (!Number.isSafeInteger(start)) return null;
		if (start >= fileSize) return "unsatisfiable";

		if (endText === "") return {
			start,
			end: fileSize - 1
		};

		const requestedEnd = Number(endText);

		if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) return null;

		return {
			start,
			end: Math.min(requestedEnd, fileSize - 1)
		};
	};

	static async thumbnail(media: MediaRow, width: number, height: number, method: "crop" | "scale"): Promise<MediaThumbnailRow | undefined> {
		if (media.deleted_at !== null || Media.isEncrypted(media)) return undefined;

		const isVideo = media.content_type.startsWith("video/");

		if (!isVideo && !Media.isImage(media)) return undefined;

		// Video thumbnails are still images taken from the video (see
		// extractVideoFrame); image thumbnails keep the source format family.
		const extension = isVideo ? "png" : thumbnailExtensionByContentType[media.content_type];
		const contentType = isVideo ? "image/png" : thumbnailContentTypeByExtension[extension ?? ""];

		if (!extension || !contentType) return undefined;

		const jobKey = `${media.media_identifier}:${width}x${height}:${method}`;
		const pending = Media.thumbnailJobs.get(jobKey);

		if (pending) return pending;

		const job = Media.generateThumbnail(media, width, height, method, extension, contentType)
			.finally(() => Media.thumbnailJobs.delete(jobKey));

		Media.thumbnailJobs.set(jobKey, job);

		return job;
	};

	private static async generateThumbnail(media: MediaRow, width: number, height: number, method: "crop" | "scale", extension: string, contentType: string): Promise<MediaThumbnailRow | undefined> {
		const existing = database.connection.prepare(`
			SELECT media_identifier, width, height, method, content_type, path, size
			FROM media_thumbnails
			WHERE media_identifier = ? AND width = ? AND height = ? AND method = ? AND content_type = ?
		`).get(media.media_identifier, width, height, method, contentType) as unknown as MediaThumbnailRow | undefined;

		if (existing) {
			try {
				await stat(Media.thumbnailAbsolutePath(existing.path));
				return existing;
			} catch {
				database.connection.prepare(`
					DELETE FROM media_thumbnails
					WHERE media_identifier = ? AND width = ? AND height = ? AND method = ? AND content_type = ?
				`).run(media.media_identifier, width, height, method, contentType);
			}
		}

		const relativePath = path.join(media.media_identifier.slice(0, 2), `${media.media_identifier}_${width}x${height}_${method}.${extension}`);
		const absolutePath = Media.thumbnailAbsolutePath(relativePath);
		// The temporary name keeps the target extension: ImageMagick picks
		// the output coder from the extension, so a suffix after it made
		// e.g. GIF thumbnails come out as GIF bytes served as image/png
		// (and AVIF/BMP/TIFF/HEIC thumbnails as their source format
		// served as image/jpeg).
		const temporaryPath = path.join(path.dirname(absolutePath), `${Media.randomIdentifier()}.tmp.${extension}`);
		let framePath: string | undefined;
		let published = false;

		try {
			await mkdir(path.dirname(absolutePath), { recursive: true });

			let sourcePath = Media.pathFor(media.media_identifier);

			if (media.content_type.startsWith("video/")) {
				framePath = await Media.extractVideoFrame(sourcePath);

				if (!framePath) return undefined;

				sourcePath = framePath;
			}

			// Animated images store per-frame deltas (sub-rectangles with
			// offsets/disposal), so resizing an un-coalesced frame scales
			// and crops the delta itself instead of the composited frame
			// and the animation is torn apart. Coalesce first; formats
			// that can only hold one frame (png/jpeg output) then keep
			// the first composited frame, animated formats (gif/webp)
			// keep every composited frame. GIF uses -layers OptimizeFrame
			// rather than Optimize because Optimize runs
			// OptimizeTransparency, which corrupts palettes/alpha on
			// transparent GIFs resized with -thumbnail. WebP keeps full
			// frames because its lossy blended deltas accumulate visible
			// artefacts over many frames (full frames tested cleaner and
			// not larger here). -background none must precede -coalesce
			// (and the crop's -extent below): with the default white
			// background, -extent filled every frame after the first
			// with opaque white, so animated WebPs/GIFs kept their
			// transparency only on frame 0 (e.g. cropped avatars).
			// Coalescing needs the raised ImageMagick cache limits
			// (config.ts + policy.xml) for large animations.
			const preservesAnimation = extension === "gif" || extension === "webp";

			const argumentsList = Media.imagemagickArguments()
				.concat([
					sourcePath,
					"-background", "none",
					"-coalesce"
				]);

			if (!preservesAnimation) argumentsList.push("-delete", "1--1");

			argumentsList.push(
				"-auto-orient",
				"-strip",
				"-thumbnail",
				method === "crop" ? `${width}x${height}^` : `${width}x${height}`
			);

			if (method === "crop") argumentsList.push("-gravity", "center", "-extent", `${width}x${height}`);

			if (extension === "gif") argumentsList.push("-layers", "OptimizeFrame");

			argumentsList.push(
				"-quality", String(configuration.media.imageQuality),
				temporaryPath
			);

			await Media.runImageMagick(argumentsList);

			const thumbnailSize = (await stat(temporaryPath)).size;

			// Publish atomically: concurrent readers never see a partial file.
			await rename(temporaryPath, absolutePath);
			published = true;

			database.connection.prepare(`
				INSERT INTO media_thumbnails (media_identifier, width, height, method, content_type, path, size)
				VALUES (?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT (media_identifier, width, height, method, content_type) DO UPDATE SET
					path = excluded.path,
					size = excluded.size
			`).run(media.media_identifier, width, height, method, contentType, relativePath, thumbnailSize);

			return {
				media_identifier: media.media_identifier,
				width,
				height,
				method,
				content_type: contentType,
				path: relativePath,
				size: thumbnailSize
			};
		} catch (error) {
			if (published) await Media.unlinkIfPresent(absolutePath);
			mediaLogger.warn(`Could not generate a ${width}x${height} (${method}) thumbnail for "${media.media_identifier}":`, error);

			return undefined;
		} finally {
			await Media.unlinkIfPresent(temporaryPath);
			if (framePath !== undefined) await Media.unlinkIfPresent(framePath);
		}
	};

	private static async extractVideoFrame(videoPath: string): Promise<string | undefined> {
		await mkdir(Media.temporaryDirectory, { recursive: true });

		const framePath = path.join(Media.temporaryDirectory, `${Media.randomIdentifier()}.png`);

		// Prefer a frame near the start (fast seek before -i), fall back to
		// the very first frame for files shorter than the seek point.
		for (const seconds of [1, 0]) {
			try {
				await Media.withImageMagickSlot(async () => execFileAsync(configuration.media.ffmpeg.binary, [
					"-hide_banner",
					"-loglevel", "error",
					"-nostdin",
					"-ss", String(seconds),
					"-i", videoPath,
					"-frames:v", "1",
					"-y", framePath
				], {
					encoding: "utf8",
					maxBuffer: 1024 * 1024,
					timeout: configuration.media.ffmpeg.timeoutMilliseconds
				}));

				if ((await stat(framePath)).size > 0) return framePath;
			} catch {
				// Try the next seek point.
			}
		}

		await Media.unlinkIfPresent(framePath);

		return undefined;
	};

	static async thumbnailResponse(thumbnail: MediaThumbnailRow): Promise<Response> {
		const filePath = Media.thumbnailAbsolutePath(thumbnail.path);
		let fileSize: number;

		try {
			fileSize = (await stat(filePath)).size;
		} catch {
			throw new ErrorResponse("Thumbnail not found.", {
				errcode: ErrorCode.NotFound
			});
		}

		return new Response(Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream<Uint8Array>, {
			headers: {
				"Cache-Control": "private, max-age=31536000, immutable",
				"Content-Length": String(fileSize),
				"Content-Security-Policy": "sandbox",
				"Content-Type": thumbnail.content_type,
				"X-Content-Type-Options": "nosniff"
			}
		});
	};

	static async previewUrl(target: string, inheritedLogger: Logger = mediaLogger): Promise<Record<string, unknown>> {
		let url: URL;

		try {
			url = new URL(target);
		} catch (error) {
			throw new ErrorResponse("Invalid preview URL.", {
				errcode: ErrorCode.InvalidParameter,
				cause: error
			});
		}

		for (let redirect = 0; redirect <= configuration.media.previewUrl.maximumRedirects; redirect++) {
			await Media.validateRemoteUrl(url);

			let response: Response;

			try {
				response = await fetch(url, {
					headers: {
						"Accept": "text/html,application/xhtml+xml",
						"User-Agent": "FLow Media Preview/1.0"
					},
					redirect: "manual",
					signal: AbortSignal.timeout(configuration.media.previewUrl.timeoutMilliseconds)
				});
			} catch (error) {
				inheritedLogger.debug(`Could not fetch preview URL "${url.href}":`, error);
				return {};
			}

			if ([301, 302, 303, 307, 308].includes(response.status)) {
				const location = response.headers.get("location");

				await response.body?.cancel();

				if (!location) return {};

				url = new URL(location, url);
				continue;
			}

			if (!response.ok) {
				await response.body?.cancel();
				return {};
			}

			const contentType = (response.headers.get("content-type") ?? "").toLowerCase();

			if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
				await response.body?.cancel();
				return {};
			}

			try {
				const html = await Media.readLimitedBody(response, configuration.media.previewUrl.maximumBytes);

				inheritedLogger.debug(`Fetched preview metadata for "${url.href}".`);

				return Media.parsePreviewMetadata(html);
			} catch (error) {
				await response.body?.cancel().catch(() => undefined);
				inheritedLogger.debug(`Could not read preview URL "${url.href}":`, error);

				return {};
			}
		}

		return {};
	};

	static async cleanupExpired(): Promise<number> {
		const now = Date.now();
		const retentionRows = database.connection.prepare(`
			SELECT room_state.room_identifier, events.content
			FROM room_state
			JOIN events ON events.event_identifier = room_state.event_identifier
			WHERE room_state.type = 'm.room.retention' AND room_state.state_key = ''
		`).all() as unknown as RetentionStateRow[];

		const retentionByRoom = new Map<string, number>();

		for (const row of retentionRows) {
			try {
				const content = parseStoredJsonObject(row.content);
				const maxLifetime = content.max_lifetime;

				if (typeof maxLifetime === "number" && Number.isFinite(maxLifetime) && maxLifetime >= 0) retentionByRoom.set(row.room_identifier, maxLifetime);
			} catch {
				mediaLogger.warn(`Ignoring invalid retention state in room "${row.room_identifier}".`);
			}
		}

		if (retentionByRoom.size === 0) return 0;

		const expiredEvents: ExpiredEventRow[] = [];
		const expiredEventIdentifiers = new Set<string>();

		for (const [roomIdentifier, maxLifetime] of retentionByRoom) {
			const rows = database.connection.prepare(`
				SELECT event_identifier, room_identifier, origin_server_ts, content
				FROM events
				WHERE room_identifier = ? AND origin_server_ts + ? <= ? AND content LIKE '%mxc://%'
			`).all(roomIdentifier, maxLifetime, now) as unknown as ExpiredEventRow[];

			for (const row of rows) {
				expiredEvents.push(row);
				expiredEventIdentifiers.add(row.event_identifier);
			}
		}

		if (expiredEvents.length === 0) return 0;

		const candidates = new Map<string, { serverName: string; mediaIdentifier: string }>();

		for (const event of expiredEvents) {
			try {
				const content = parseStoredJsonObject(event.content);

				for (const reference of Media.extractMediaReferences(content)) candidates.set(reference.mediaIdentifier, reference);
			} catch {
				mediaLogger.warn(`Ignoring invalid event content for retention in room "${event.room_identifier}".`);
			}
		}

		let deleted = 0;

		for (const candidate of candidates.values()) {
			if (candidate.serverName.toLowerCase() !== configuration.server.name) continue;

			const media = Media.find(candidate.serverName, candidate.mediaIdentifier);

			if (!media) continue;

			if (Media.isReferencedOutsideExpiredEvents(media, expiredEventIdentifiers, retentionByRoom, now)) continue;

			await Media.delete(media);
			deleted++;
		}

		if (deleted > 0) mediaLogger.info(`Retention deleted ${deleted} media blob(s).`);

		return deleted;
	};

	static async cleanupOrphans(): Promise<number> {
		const cutoff = Date.now() - configuration.media.orphanMaximumAgeMilliseconds;
		const candidates = database.connection.prepare(`
			SELECT media_identifier, content_hash, content_type, size, filename, uploader, created_at, width, height, deleted_at
			FROM media
			WHERE deleted_at IS NULL AND created_at <= ?
		`).all(cutoff) as unknown as MediaRow[];

		let deleted = 0;

		for (const media of candidates) {
			if (Media.isReferenced(media)) continue;

			await Media.delete(media);
			deleted++;
		}

		if (deleted > 0) mediaLogger.info(`Orphan cleanup deleted ${deleted} unreferenced media blob(s).`);

		await Media.evictStaleRemoteCache(cutoff);

		return deleted;
	};

	private static isReferenced(media: MediaRow): boolean {
		const needle = `mxc://${configuration.server.name}/${media.media_identifier}`;

		const reference = database.connection.prepare(`
			SELECT 1 FROM users WHERE avatar_url = ?
			UNION ALL
			SELECT 1 FROM events WHERE instr(content, ?) > 0
			UNION ALL
			SELECT 1 FROM account_data WHERE instr(content, ?) > 0
			UNION ALL
			SELECT 1 FROM room_account_data WHERE instr(content, ?) > 0
			LIMIT 1
		`).get(needle, needle, needle, needle);

		return reference !== undefined;
	};

	private static async evictStaleRemoteCache(cutoff: number): Promise<void> {
		let shards;

		try {
			shards = await readdir(Media.remoteCacheDirectory, { withFileTypes: true });
		} catch {
			return;
		}

		for (const shard of shards) {
			if (!shard.isDirectory()) continue;

			const directory = path.join(Media.remoteCacheDirectory, shard.name);
			let entries: string[];

			try {
				entries = await readdir(directory);
			} catch {
				continue;
			}

			for (const entry of entries) {
				const filePath = path.join(directory, entry);
				const isBody = entry.endsWith(".body");
				const isTemporary = entry.includes(".tmp-");
				const isMetadata = entry.endsWith(".json");

				if (!isBody && !isTemporary && !isMetadata) continue;

				try {
					if ((await stat(filePath)).mtimeMs > cutoff) continue;
				} catch {
					continue;
				}

				if (isBody) {
					await Media.unlinkIfPresent(filePath);
					await Media.unlinkIfPresent(path.join(directory, `${entry.slice(0, -".body".length)}.json`));
				} else if (isTemporary) {
					await Media.unlinkIfPresent(filePath);
				}
				// Stale metadata without a body is collected with its body;
				// a lone metadata file is ignored here and fails size checks
				// on read, so it can never be served.
			}
		}
	};

	private static remoteCachePaths(serverName: string, mediaIdentifier: string): { body: string; metadata: string } {
		if (!mediaIdentifierPattern.test(mediaIdentifier)) throw new Error("Invalid media identifier.");

		const key = createHash("sha256").update(`${serverName.toLowerCase()}/${mediaIdentifier}`).digest("hex");
		const directory = path.join(Media.remoteCacheDirectory, key.slice(0, 2));

		return {
			body: path.join(directory, `${key}.body`),
			metadata: path.join(directory, `${key}.json`)
		};
	};

	static async remoteCachedResponse(serverName: string, mediaIdentifier: string, rangeHeader?: string | null, filenameOverride?: string): Promise<Response | undefined> {
		let paths: { body: string; metadata: string };

		try {
			paths = Media.remoteCachePaths(serverName, mediaIdentifier);
		} catch {
			return undefined;
		}

		try {
			const metadata = parseStoredJsonObject(await readFile(paths.metadata, "utf8"));
			const contentType = metadata.content_type;
			const size = metadata.size;
			const filename = metadata.filename;

			if (typeof contentType !== "string" || !declaredContentTypePattern.test(contentType)) return undefined;
			if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0) return undefined;
			if (filename !== null && filename !== undefined && typeof filename !== "string") return undefined;
			if ((await stat(paths.body)).size !== size) return undefined;

			return Media.serveFile(paths.body, contentType, Media.filenameOverride(filenameOverride) ?? (typeof filename === "string" ? filename : mediaIdentifier), rangeHeader);
		} catch {
			return undefined;
		}
	};

	static sanitizeRemoteResponse(response: Response, fallbackName: string = "file", options: { cacheControl?: string } = {}): Response {
		if (response.status === 204 || response.status === 205 || response.status === 304) return new Response(null, {
			status: response.status,
			statusText: response.statusText
		});

		const rawContentType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]?.trim().toLowerCase() ?? "application/octet-stream";
		const contentType = declaredContentTypePattern.test(rawContentType) ? rawContentType : "application/octet-stream";
		const headerFilename = Media.filenameFromContentDisposition(response.headers.get("content-disposition"));
		let fallbackFilename = "file";

		try {
			fallbackFilename = Media.filenameOverride(fallbackName) ?? "file";
		} catch {
			// Keep the generic fallback.
		}

		const filename = headerFilename ?? fallbackFilename;
		const headers = new Headers({
			"Accept-Ranges": "bytes",
			"Cache-Control": options.cacheControl ?? "private, max-age=31536000, immutable",
			"Content-Disposition": Media.contentDispositionFor(filename, contentType),
			"Content-Security-Policy": "sandbox",
			"Content-Type": contentType,
			"X-Content-Type-Options": "nosniff"
		});
		const contentRange = response.headers.get("content-range");

		if (contentRange !== null) headers.set("Content-Range", contentRange);

		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers
		});
	};

	static async cacheRemoteMedia(serverName: string, mediaIdentifier: string, response: Response): Promise<Response> {
		if (response.status !== 200 || !response.body || !mediaIdentifierPattern.test(mediaIdentifier)) return Media.sanitizeRemoteResponse(response, mediaIdentifier);

		const declaredLength = Number(response.headers.get("content-length"));

		if (Number.isSafeInteger(declaredLength) && declaredLength >= 0 && declaredLength > configuration.media.maximumUploadBytes) return Media.sanitizeRemoteResponse(response, mediaIdentifier);

		const contentType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]?.trim().toLowerCase() || "application/octet-stream";

		if (!declaredContentTypePattern.test(contentType)) return Media.sanitizeRemoteResponse(response, mediaIdentifier);

		let paths: { body: string; metadata: string };

		try {
			paths = Media.remoteCachePaths(serverName, mediaIdentifier);
		} catch {
			return Media.sanitizeRemoteResponse(response, mediaIdentifier);
		}

		try {
			await mkdir(path.dirname(paths.body), { recursive: true });
		} catch {
			return Media.sanitizeRemoteResponse(response, mediaIdentifier);
		}

		const filename = Media.filenameFromContentDisposition(response.headers.get("content-disposition"));
		const temporaryBody = `${paths.body}.tmp-${Media.randomIdentifier()}`;
		const temporaryMetadata = `${paths.metadata}.tmp-${Media.randomIdentifier()}`;
		const writeStream = createWriteStream(temporaryBody);

		let size = 0;
		let oversized = false;
		let failed = false;
		let committed = false;
		let cleanedUp = false;
		let waitingForDrain: (() => void) | undefined;

		const releaseDrain = (): void => {
			const release = waitingForDrain;

			waitingForDrain = undefined;
			release?.();
		};

		writeStream.on("error", () => {
			failed = true;
			releaseDrain();
		});
		writeStream.on("close", releaseDrain);

		const cleanup = async (): Promise<void> => {
			if (cleanedUp) return;
			cleanedUp = true;
			releaseDrain();
			writeStream.destroy();
			await Media.unlinkIfPresent(temporaryBody);
			await Media.unlinkIfPresent(temporaryMetadata);
		};

		const saver = new Transform({
			transform(chunk: Buffer | Uint8Array, _encoding, callback) {
				const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

				size += buffer.length;

				if (size > configuration.media.maximumUploadBytes) {
					if (!oversized) {
						oversized = true;
						writeStream.destroy();
					}

					callback(null, buffer);

					return;
				}

				if (failed || writeStream.destroyed) {
					callback(null, buffer);

					return;
				}

				const written = writeStream.write(buffer, (error) => {
					if (error) failed = true;
				});

				if (written) callback(null, buffer);
				else {
					waitingForDrain = () => callback(null, buffer);
					writeStream.once("drain", () => {
						const release = waitingForDrain;

						waitingForDrain = undefined;
						release?.();
					});
				}
			},

			async flush(callback) {
				try {
					if (!failed && !oversized) {
						await new Promise<void>((resolve, reject) => {
							if (writeStream.destroyed) {
								reject(new Error("Temporary media stream was destroyed."));

								return;
							}

							const onError = (error: Error): void => reject(error);

							writeStream.once("error", onError);
							writeStream.end(() => {
								writeStream.off("error", onError);
								resolve();
							});
						});

						if (!failed) {
							const metadata: RemoteMediaMetadata = {
								content_type: contentType,
								filename,
								size
							};

							await writeFile(temporaryMetadata, JSON.stringify(metadata));
							await rename(temporaryBody, paths.body);
							await rename(temporaryMetadata, paths.metadata);
							committed = true;
						}
					}
				} catch {
					failed = true;
				}

				callback();
			}
		});

		saver.on("close", () => {
			if (!committed) void cleanup();
		});

		const source = Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream);
		source.on("error", () => {
			failed = true;
			writeStream.destroy();
			saver.destroy();
		});
		source.on("close", () => {
			// A normal end also emits "close"; only abort the write when the
			// upstream stream was cancelled before finishing.
			if (!committed && !source.readableEnded) {
				failed = true;
				writeStream.destroy();
				saver.destroy();
			}
		});

		const stream = Readable.toWeb(source.pipe(saver)) as unknown as ReadableStream<Uint8Array>;

		return new Response(stream, {
			status: 200,
			headers: {
				"Cache-Control": "private, max-age=31536000, immutable",
				"Content-Disposition": Media.contentDispositionFor(filename ?? mediaIdentifier, contentType),
				"Content-Security-Policy": "sandbox",
				"Content-Type": contentType,
				"X-Content-Type-Options": "nosniff"
			}
		});
	};

	private static filenameFromContentDisposition(value: string | null): string | null {
		if (!value) return null;

		const star = /filename\*=UTF-8''([^;]+)/i.exec(value);

		if (star?.[1]) {
			try {
				return Media.filenameOverride(decodeURIComponent(star[1]));
			} catch {
				// Fall through to the plain filename below.
			}
		}

		const plain = /filename="([^"]+)"/i.exec(value)?.[1] ?? /filename=([^;]+)/i.exec(value)?.[1];

		return plain === undefined ? null : Media.filenameOverride(plain.trim());
	};

	static validateFilename(value: unknown): string | null {
		if (value === undefined || value === null) return null;

		if (typeof value !== "string") throw new ErrorResponse("The filename must be a string.", {
			errcode: ErrorCode.InvalidParameter
		});

		const filename = value.trim();

		if (filename === "") return null;

		if (!configuration.media.filenamePattern.test(filename)) throw new ErrorResponse("Invalid filename.", {
			errcode: ErrorCode.InvalidParameter
		});

		return filename;
	};

	static validateDeclaredContentType(value: string | null): string {
		if (value === null || value.trim() === "") return "application/octet-stream";

		const mediaType = value.split(";")[0]?.trim().toLowerCase() ?? "";

		if (!declaredContentTypePattern.test(mediaType)) throw new ErrorResponse("Invalid content type.", {
			errcode: ErrorCode.InvalidParameter
		});

		return mediaType;
	};

	private static async writeBody(body: ReadableStream<Uint8Array> | null, target: string): Promise<void> {
		if (body === null) {
			await writeFile(target, Buffer.alloc(0));

			return;
		}

		let size = 0;

		const limiter = new Transform({
			transform(chunk: Buffer | Uint8Array, _encoding, callback) {
				const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

				size += buffer.length;

				if (size > configuration.media.maximumUploadBytes) {
					callback(new ErrorResponse("The media file is too large.", {
						errcode: ErrorCode.TooLarge
					}));

					return;
				}

				callback(null, buffer);
			}
		});

		try {
			await pipeline(
				Readable.fromWeb(body as unknown as import("node:stream/web").ReadableStream),
				limiter,
				createWriteStream(target)
			);
		} catch (error) {
			await Media.unlinkIfPresent(target);

			if (error instanceof ErrorResponse) throw error;

			throw new ErrorResponse("Could not read the media body.", {
				errcode: ErrorCode.BadJson,
				cause: error
			});
		}
	};

	private static async readHead(filePath: string): Promise<Buffer> {
		const handle = await open(filePath, "r");

		try {
			const buffer = Buffer.alloc(512);
			const result = await handle.read(buffer, 0, buffer.length, 0);

			return buffer.subarray(0, result.bytesRead);
		} finally {
			await handle.close();
		}
	};

	private static sniff(head: Buffer, declaredContentType: string): SniffResult {
		const text = head.toString("utf8").trimStart().toLowerCase();
		const isSvg = text.startsWith("<svg") || (text.startsWith("<?xml") && text.includes("<svg"));
		const detected = Media.detectContentType(head);

		if (isSvg) return {
			contentType: "image/svg+xml",
			isImage: true,
			isOpaque: false,
			isSvg: true
		};

		if (declaredContentType === "application/octet-stream" || declaredContentType === "image/svg+xml") return {
			contentType: declaredContentType === "image/svg+xml" ? "image/svg+xml" : "application/octet-stream",
			isImage: declaredContentType === "image/svg+xml",
			isOpaque: declaredContentType !== "image/svg+xml",
			isSvg: declaredContentType === "image/svg+xml"
		};

		if (detected === null) {
			if (declaredContentType.startsWith("text/") && Media.looksLikeText(head)) return {
				contentType: declaredContentType,
				isImage: false,
				isOpaque: false,
				isSvg: false
			};

			return {
				contentType: "application/octet-stream",
				isImage: false,
				isOpaque: true,
				isSvg: false
			};
		}

		if (declaredContentType.startsWith("image/") && !detected.startsWith("image/")) return {
			contentType: "application/octet-stream",
			isImage: false,
			isOpaque: true,
			isSvg: false
		};

		return {
			contentType: detected,
			isImage: detected.startsWith("image/"),
			isOpaque: false,
			isSvg: false
		};
	};

	private static detectContentType(head: Buffer): string | null {
		if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47 && head[4] === 0x0d && head[5] === 0x0a && head[6] === 0x1a && head[7] === 0x0a) return "image/png";
		if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
		if (head.length >= 6 && (head.toString("ascii", 0, 6) === "GIF87a" || head.toString("ascii", 0, 6) === "GIF89a")) return "image/gif";
		if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") return "image/webp";
		if (head.length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WAVE") return "audio/wav";
		if (head.length >= 2 && head[0] === 0x42 && head[1] === 0x4d) return "image/bmp";
		if (head.length >= 4 && ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) || (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a))) return "image/tiff";
		if (head.length >= 5 && head.toString("ascii", 0, 5) === "%PDF-") return "application/pdf";
		if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 0x03 || head[2] === 0x05 || head[2] === 0x07) && (head[3] === 0x04 || head[3] === 0x06 || head[3] === 0x08)) return "application/zip";
		if (head.length >= 4 && head[0] === 0x1f && head[1] === 0x8b) return "application/gzip";
		if (head.length >= 4 && head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) return "audio/ogg";
		if (head.length >= 4 && head.toString("ascii", 0, 4) === "fLaC") return "audio/flac";
		if (head.length >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "video/webm";
		if (head.length >= 3 && head.toString("ascii", 0, 3) === "ID3") return "audio/mpeg";
		if (head.length >= 2 && head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0) return "audio/mpeg";

		if (head.length >= 12 && head.toString("ascii", 4, 8) === "ftyp") {
			const brand = head.toString("ascii", 8, 12).trim().toLowerCase();

			if (brand.startsWith("heic") || brand.startsWith("heix") || brand.startsWith("hevc") || brand === "mif1" || brand === "msf1") return "image/heic";
			if (brand === "avif" || brand === "avis") return "image/avif";
			if (brand === "m4a " || brand === "m4b ") return "audio/mp4";

			return "video/mp4";
		}

		return null;
	};

	private static looksLikeText(head: Buffer): boolean {
		if (head.length === 0) return true;

		let printable = 0;

		for (const byte of head) {
			if (byte === 0) return false;
			if (byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127) || byte >= 194) printable++;
		}

		return printable / head.length > 0.9;
	};

	private static async identify(filePath: string): Promise<MediaDimensions | undefined> {
		try {
			// Only the first frame: for animated images `-format` prints
			// one "%w %h" per (delta) frame with no separator, so parsing
			// the whole output yields nonsense dimensions (and can trip
			// the pixel limit on legitimate animated uploads).
			const result = await Media.runImageMagick([
				"identify",
				"-ping",
				...Media.imagemagickArguments(),
				"-format",
				"%w %h",
				`${filePath}[0]`
			]);

			const [widthText, heightText] = result.stdout.trim().split(/\s+/);
			const width = Number(widthText);
			const height = Number(heightText);

			if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) return undefined;

			return {
				width,
				height
			};
		} catch (error) {
			mediaLogger.warn(`Could not identify image "${filePath}":`, error);
			return undefined;
		}
	};

	private static async processImage(filePath: string, contentType: string): Promise<ProcessedImage | undefined> {
		const extension = extensionByContentType[contentType];

		if (!extension) return undefined;

		const outputPath = path.join(Media.temporaryDirectory, `${Media.randomIdentifier()}.${extension}`);
		// Coalesce so animated deltas are resized as composited frames
		// (see generateThumbnail); max-dimension resizing is a no-op for
		// most images, but an un-coalesced shrink garbles every frame
		// after the first.
		const argumentsList = Media.imagemagickArguments().concat([
			filePath,
			"-coalesce",
			"-auto-orient",
			"-strip"
		]);

		if (contentType === "image/png" || contentType === "image/gif") argumentsList.push("-define", "png:compression-level=9");

		argumentsList.push(
			"-resize", `${configuration.media.maximumImageDimension}x${configuration.media.maximumImageDimension}>`
		);

		// GIF uses OptimizeFrame instead of Optimize to avoid the
		// OptimizeTransparency pass corrupting transparent GIF palettes
		// (see generateThumbnail); WebP keeps full frames to avoid lossy
		// delta artefacts accumulating.
		if (contentType === "image/gif") argumentsList.push("-layers", "OptimizeFrame");

		argumentsList.push(
			"-quality", String(configuration.media.imageQuality),
			outputPath
		);

		try {
			await Media.runImageMagick(argumentsList);

			const dimensions = await Media.identify(outputPath);

			if (!dimensions) {
				await Media.unlinkIfPresent(outputPath);
				return undefined;
			}

			return {
				path: outputPath,
				dimensions
			};
		} catch (error) {
			await Media.unlinkIfPresent(outputPath);
			mediaLogger.warn(`Could not process image "${filePath}", keeping the original:`, error);
			return undefined;
		}
	};

	private static imagemagickArguments(): string[] {
		return [
			"-limit", "memory", configuration.media.imagemagick.memoryLimit,
			"-limit", "map", configuration.media.imagemagick.mapLimit,
			"-limit", "disk", configuration.media.imagemagick.diskLimit,
			"-limit", "time", String(Math.ceil(configuration.media.imagemagick.timeoutMilliseconds / 1000))
		];
	};

	private static async runImageMagick(argumentsList: string[]): Promise<{ stdout: string; stderr: string }> {
		await mkdir(Media.temporaryDirectory, { recursive: true });

		return Media.withImageMagickSlot(async () => {
			return execFileAsync(configuration.media.imagemagick.binary, argumentsList, {
				encoding: "utf8",
				env: {
					...process.env,
					MAGICK_CONFIGURE_PATH: Media.imagemagickConfigurationDirectory,
					MAGICK_TEMPORARY_PATH: Media.temporaryDirectory
				},
				maxBuffer: 1024 * 1024,
				timeout: configuration.media.imagemagick.timeoutMilliseconds
			});
		});
	};

	private static async withImageMagickSlot<T>(callback: () => Promise<T>): Promise<T> {
		if (Media.runningJobs >= configuration.media.imagemagick.maximumConcurrentJobs) await new Promise<void>((resolve) => {
			Media.waitingJobs.push(resolve);
		});
		else Media.runningJobs++;

		try {
			return await callback();
		} finally {
			const next = Media.waitingJobs.shift();

			// Hand the occupied slot directly to the next waiter; only release
			// the slot when nobody is waiting.
			if (next) next();
			else Media.runningJobs--;
		}
	};

	private static async hashFile(filePath: string): Promise<string> {
		const hash = createHash("sha256");

		for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);

		return hash.digest("hex");
	};

	private static findByContentHash(contentHash: string, contentType: string): MediaRow | undefined {
		return database.connection.prepare(`
			SELECT media_identifier, content_hash, content_type, size, filename, uploader, created_at, width, height, deleted_at
			FROM media
			WHERE content_hash = ? AND content_type = ? AND deleted_at IS NULL
			ORDER BY created_at
			LIMIT 1
		`).get(contentHash, contentType) as unknown as MediaRow | undefined;
	};

	private static randomIdentifier(): string {
		return randomBytes(configuration.media.identifierBytes).toString("base64url");
	};

	private static thumbnailAbsolutePath(relativePath: string): string {
		return path.join(Media.storageDirectory, relativePath);
	};

	private static contentDispositionFor(filename: string, contentType: string): string {
		const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_").slice(0, 255) || "file";
		// RFC 5987 attr-char excludes ' ( ) * in addition to what encodeURIComponent escapes.
		const encoded = encodeURIComponent(filename).replace(/['()*]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);

		return `${Media.isInline(contentType) ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
	};

	private static isInline(contentType: string): boolean {
		const normalized = contentType.split(";")[0]?.trim().toLowerCase() ?? "";

		if (normalized === "image/svg+xml" || normalized === "text/html" || normalized === "application/xhtml+xml") return false;

		return normalized.startsWith("image/") || normalized.startsWith("audio/") || normalized.startsWith("video/");
	};

	private static extractMediaReferences(content: unknown): Array<{ serverName: string; mediaIdentifier: string }> {
		const references: Array<{ serverName: string; mediaIdentifier: string }> = [];

		const visit = (value: unknown): void => {
			if (typeof value === "string") {
				for (const match of value.matchAll(mxcPattern)) {
					const serverName = match[1];
					const mediaIdentifier = match[2];

					if (serverName && mediaIdentifier) references.push({
						serverName,
						mediaIdentifier
					});
				}

				return;
			}

			if (Array.isArray(value)) {
				for (const item of value) visit(item);

				return;
			}

			if (typeof value === "object" && value !== null) {
				for (const item of Object.values(value)) visit(item);
			}
		};

		visit(content);

		return references;
	};

	private static isReferencedOutsideExpiredEvents(
		media: MediaRow,
		expiredEventIdentifiers: ReadonlySet<string>,
		retentionByRoom: ReadonlyMap<string, number>,
		now: number
	): boolean {
		const needle = `mxc://${configuration.server.name}/${media.media_identifier}`;

		const profileReference = database.connection.prepare(`
			SELECT 1 FROM users WHERE avatar_url = ?
			UNION ALL
			SELECT 1 FROM events WHERE type = 'm.room.avatar' AND instr(content, ?) > 0
			LIMIT 1
		`).get(needle, needle);

		if (profileReference) return true;

		const referencingEvents = database.connection.prepare(`
			SELECT event_identifier, room_identifier, origin_server_ts
			FROM events
			WHERE instr(content, ?) > 0
		`).all(needle) as unknown as ReferencingEventRow[];

		return referencingEvents.some((event) => {
			const maxLifetime = retentionByRoom.get(event.room_identifier);

			return !expiredEventIdentifiers.has(event.event_identifier) || maxLifetime === undefined || event.origin_server_ts + maxLifetime > now;
		});
	};

	private static async delete(media: MediaRow): Promise<void> {
		const thumbnails = database.connection.prepare(`
			SELECT media_identifier, width, height, method, content_type, path, size
			FROM media_thumbnails
			WHERE media_identifier = ?
		`).all(media.media_identifier) as unknown as MediaThumbnailRow[];

		const deletedAt = Date.now();

		database.connection.prepare(`
			UPDATE media SET deleted_at = ? WHERE media_identifier = ? AND deleted_at IS NULL
		`).run(deletedAt, media.media_identifier);

		database.connection.prepare("DELETE FROM media_thumbnails WHERE media_identifier = ?").run(media.media_identifier);

		for (const thumbnail of thumbnails) await Media.unlinkIfPresent(Media.thumbnailAbsolutePath(thumbnail.path));

		await Media.unlinkIfPresent(Media.pathFor(media.media_identifier));
	};

	private static async unlinkIfPresent(filePath: string): Promise<void> {
		try {
			await unlink(filePath);
		} catch (error) {
			if (!(error instanceof Error) || !("code" in error) || error.code !== "ENOENT") mediaLogger.debug(`Could not remove "${filePath}":`, error);
		}
	};

	private static async validateRemoteUrl(url: URL): Promise<void> {
		if (url.protocol !== "http:" && url.protocol !== "https:") throw new ErrorResponse("Only HTTP and HTTPS preview URLs are allowed.", {
			errcode: ErrorCode.Forbidden
		});

		const hostname = Network.normalizeHostname(url.hostname);
		const allowedHosts = configuration.media.previewUrl.allowedHosts;

		if (allowedHosts.length > 0 && !allowedHosts.some((allowed) => hostname === allowed.toLowerCase() || hostname.endsWith(`.${allowed.toLowerCase()}`))) throw new ErrorResponse("This preview host is not allowed.", {
			errcode: ErrorCode.Forbidden
		});

		await Network.assertPublicHost(hostname, "preview");
	};

	private static async readLimitedBody(response: Response, maximumBytes: number): Promise<string> {
		if (!response.body) return "";

		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;

		try {
			while (true) {
				const result = await reader.read();

				if (result.done) break;

				size += result.value.length;

				if (size > maximumBytes) {
					chunks.push(result.value.subarray(0, Math.max(0, result.value.length - (size - maximumBytes))));
					break;
				}

				chunks.push(result.value);
			}
		} finally {
			await reader.cancel();
		}

		return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
	};

	private static parsePreviewMetadata(html: string): Record<string, unknown> {
		const metadata: Record<string, unknown> = {};
		const metaTags = html.match(/<meta\b[^>]*>/gi) ?? [];
		const attributesPattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

		for (const tag of metaTags) {
			const attributes: Record<string, string> = {};

			for (const match of tag.matchAll(attributesPattern)) {
				const name = match[1]?.toLowerCase();
				const value = match[2] ?? match[3] ?? match[4];

				if (name && value !== undefined) attributes[name] = Media.decodeHtmlEntities(value);
			}

			const key = (attributes.property ?? attributes.name ?? "").toLowerCase();

			if (!key.startsWith("og:") || attributes.content === undefined) continue;

			metadata[key] = attributes.content.slice(0, 4096);
		}

		if (metadata["og:title"] === undefined) {
			const title = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1];

			if (title) metadata["og:title"] = Media.decodeHtmlEntities(title).trim().slice(0, 4096);
		}

		if (metadata["og:description"] === undefined) {
			const description = metaTags.find((tag) => /\bname\s*=\s*["']description["']/i.test(tag));

			if (description) {
				const content = /content\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(description);

				if (content) metadata["og:description"] = Media.decodeHtmlEntities(content[1] ?? content[2] ?? "").slice(0, 4096);
			}
		}

		return metadata;
	};

	private static decodeHtmlEntities(value: string): string {
		return value.replace(/&(#x?[0-9a-f]+|amp|lt|gt|quot|apos|#39);/gi, (entity, code: string) => {
			const normalized = code.toLowerCase();

			if (normalized === "amp") return "&";
			if (normalized === "lt") return "<";
			if (normalized === "gt") return ">";
			if (normalized === "quot") return "\"";
			if (normalized === "apos" || normalized === "#39") return "'";

			if (normalized.startsWith("#x")) {
				const codepoint = Number.parseInt(normalized.slice(2), 16);

				return Number.isFinite(codepoint) && codepoint >= 0 && codepoint <= 0x10ffff ? String.fromCodePoint(codepoint) : entity;
			}

			if (normalized.startsWith("#")) {
				const codepoint = Number.parseInt(normalized.slice(1), 10);

				return Number.isFinite(codepoint) && codepoint >= 0 && codepoint <= 0x10ffff ? String.fromCodePoint(codepoint) : entity;
			}

			return entity;
		});
	};
};