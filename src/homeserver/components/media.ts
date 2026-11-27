import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { lookup } from "node:dns/promises";
import { createReadStream, createWriteStream } from "node:fs";
import { link, mkdir, open, rename, stat, unlink, writeFile } from "node:fs/promises";
import { BlockList, isIP } from "node:net";
import path from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

import { ErrorCode } from "../../shared/error.ts";
import { logger, type Logger } from "../../shared/logger.ts";

import { configuration } from "../config.ts";
import { database } from "../lib/database.ts";
import { parseStoredJsonObject } from "../lib/json.ts";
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
	content_type: string;
	path: string;
	size: number;
};

export interface MediaUploadOptions {
	uploader: string;
	filename: string | null;
	declaredContentType: string;
	declaredLength?: number;
	body: ReadableStream<Uint8Array> | null;
};

export interface MediaUploadResult {
	mediaIdentifier: string;
	contentUri: string;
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
	"image/gif": "png",
	"image/heic": "jpg",
	"image/heif": "jpg",
	"image/jpeg": "jpg",
	"image/png": "png",
	"image/tiff": "jpg",
	"image/webp": "webp"
});

const thumbnailContentTypeByExtension: Readonly<Record<string, string>> = Object.freeze({
	"jpg": "image/jpeg",
	"png": "image/png",
	"webp": "image/webp"
});

const mediaLogger = logger.clone("[Media]");

const blockedIpv4 = new BlockList();
blockedIpv4.addSubnet("0.0.0.0", 8);
blockedIpv4.addSubnet("10.0.0.0", 8);
blockedIpv4.addSubnet("100.64.0.0", 10);
blockedIpv4.addSubnet("127.0.0.0", 8);
blockedIpv4.addSubnet("169.254.0.0", 16);
blockedIpv4.addSubnet("172.16.0.0", 12);
blockedIpv4.addSubnet("192.0.0.0", 24);
blockedIpv4.addSubnet("192.0.2.0", 24);
blockedIpv4.addSubnet("192.88.99.0", 24);
blockedIpv4.addSubnet("192.168.0.0", 16);
blockedIpv4.addSubnet("198.18.0.0", 15);
blockedIpv4.addSubnet("198.51.100.0", 24);
blockedIpv4.addSubnet("203.0.113.0", 24);
blockedIpv4.addSubnet("224.0.0.0", 4);
blockedIpv4.addSubnet("240.0.0.0", 4);

const blockedIpv6 = new BlockList();
blockedIpv6.addSubnet("::", 96, "ipv6");
blockedIpv6.addSubnet("::ffff:0:0", 96, "ipv6");
blockedIpv6.addSubnet("64:ff9b::", 96, "ipv6");
blockedIpv6.addSubnet("64:ff9b:1::", 48, "ipv6");
blockedIpv6.addSubnet("100::", 64, "ipv6");
blockedIpv6.addSubnet("2001:2::", 48, "ipv6");
blockedIpv6.addSubnet("2001:10::", 28, "ipv6");
blockedIpv6.addSubnet("2001:20::", 28, "ipv6");
blockedIpv6.addSubnet("2001:db8::", 32, "ipv6");
blockedIpv6.addSubnet("2001:0::", 32, "ipv6");
blockedIpv6.addSubnet("2002::", 16, "ipv6");
blockedIpv6.addSubnet("fc00::", 7, "ipv6");
blockedIpv6.addSubnet("fe80::", 10, "ipv6");
blockedIpv6.addSubnet("fec0::", 10, "ipv6");
blockedIpv6.addSubnet("ff00::", 8, "ipv6");

export class Media {
	private static readonly storageDirectory = path.resolve(
		import.meta.dirname,
		"../../..",
		configuration.storage.directory,
		"media"
	);

	private static readonly temporaryDirectory = path.join(Media.storageDirectory, "temporary");

	private static readonly imagemagickConfigurationDirectory = path.resolve(import.meta.dirname, "../imagemagick");

	private static runningJobs = 0;

	private static readonly waitingJobs: Array<() => void> = [];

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
				contentUri: `mxc://${configuration.server.name}/${mediaIdentifier}`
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

	static async response(media: MediaRow): Promise<Response> {
		const filePath = Media.pathFor(media.media_identifier);
		let fileSize: number;

		try {
			fileSize = (await stat(filePath)).size;
		} catch {
			throw new ErrorResponse("Media not found.", {
				errcode: ErrorCode.NotFound
			});
		}

		const headers = new Headers({
			"Cache-Control": "private, max-age=31536000, immutable",
			"Content-Disposition": Media.contentDisposition(media),
			"Content-Length": String(fileSize),
			"Content-Type": media.content_type,
			"X-Content-Type-Options": "nosniff"
		});

		if (!Media.isInline(media.content_type)) headers.set("Content-Security-Policy", "sandbox");

		const stream = Readable.toWeb(createReadStream(filePath)) as unknown as ReadableStream<Uint8Array>;

		return new Response(stream, {
			headers
		});
	};

	static async thumbnail(media: MediaRow, width: number, height: number, method: "crop" | "scale"): Promise<MediaThumbnailRow | undefined> {
		if (media.deleted_at !== null || !Media.isImage(media) || Media.isEncrypted(media)) return undefined;

		const extension = thumbnailExtensionByContentType[media.content_type];

		if (!extension) return undefined;

		const contentType = thumbnailContentTypeByExtension[extension];

		if (!contentType) return undefined;

		const existing = database.connection.prepare(`
			SELECT media_identifier, width, height, content_type, path, size
			FROM media_thumbnails
			WHERE media_identifier = ? AND width = ? AND height = ? AND content_type = ?
		`).get(media.media_identifier, width, height, contentType) as unknown as MediaThumbnailRow | undefined;

		if (existing) {
			try {
				await stat(Media.thumbnailAbsolutePath(existing.path));
				return existing;
			} catch {
				database.connection.prepare(`
					DELETE FROM media_thumbnails
					WHERE media_identifier = ? AND width = ? AND height = ? AND content_type = ?
				`).run(media.media_identifier, width, height, contentType);
			}
		}

		const relativePath = path.join(media.media_identifier.slice(0, 2), `${media.media_identifier}_${width}x${height}.${extension}`);
		const absolutePath = Media.thumbnailAbsolutePath(relativePath);

		await mkdir(path.dirname(absolutePath), { recursive: true });

		const argumentsList = Media.imagemagickArguments()
			.concat([
				Media.pathFor(media.media_identifier),
				"-auto-orient",
				"-strip",
				"-thumbnail",
				method === "crop" ? `${width}x${height}^` : `${width}x${height}`
			]);

		if (method === "crop") argumentsList.push("-gravity", "center", "-extent", `${width}x${height}`);

		argumentsList.push(
			"-quality", String(configuration.media.imageQuality),
			absolutePath
		);

		try {
			await Media.runImageMagick(argumentsList);

			const thumbnailSize = (await stat(absolutePath)).size;

			database.connection.prepare(`
				INSERT INTO media_thumbnails (media_identifier, width, height, content_type, path, size)
				VALUES (?, ?, ?, ?, ?, ?)
				ON CONFLICT (media_identifier, width, height, content_type) DO UPDATE SET
					path = excluded.path,
					size = excluded.size
			`).run(media.media_identifier, width, height, contentType, relativePath, thumbnailSize);

			return {
				media_identifier: media.media_identifier,
				width,
				height,
				content_type: contentType,
				path: relativePath,
				size: thumbnailSize
			};
		} catch (error) {
			await Media.unlinkIfPresent(absolutePath);
			mediaLogger.warn(`Could not generate a ${width}x${height} thumbnail for "${media.media_identifier}":`, error);

			return undefined;
		}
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

			const html = await Media.readLimitedBody(response, configuration.media.previewUrl.maximumBytes);

			inheritedLogger.debug(`Fetched preview metadata for "${url.href}".`);

			return Media.parsePreviewMetadata(html);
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
			const result = await Media.runImageMagick([
				"identify",
				"-ping",
				...Media.imagemagickArguments(),
				"-format",
				"%w %h",
				filePath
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
		const argumentsList = Media.imagemagickArguments().concat([
			filePath,
			"-auto-orient",
			"-strip"
		]);

		if (contentType === "image/png" || contentType === "image/gif") argumentsList.push("-define", "png:compression-level=9");

		argumentsList.push(
			"-resize", `${configuration.media.maximumImageDimension}x${configuration.media.maximumImageDimension}>`,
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
		if (Media.runningJobs >= configuration.media.imagemagick.maximumConcurrentJobs) {
			await new Promise<void>((resolve) => {
				Media.waitingJobs.push(resolve);
			});
		}

		Media.runningJobs++;

		try {
			return await callback();
		} finally {
			Media.runningJobs--;

			const next = Media.waitingJobs.shift();

			if (next) next();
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

	private static contentDisposition(media: MediaRow): string {
		const filename = media.filename ?? media.media_identifier;
		const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_").slice(0, 255) || "file";
		const encoded = encodeURIComponent(filename);

		return `${Media.isInline(media.content_type) ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
	};

	private static isInline(contentType: string): boolean {
		return contentType.startsWith("image/") || contentType.startsWith("audio/") || contentType.startsWith("video/");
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
			SELECT media_identifier, width, height, content_type, path, size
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

		const hostname = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");

		if (hostname === "localhost" || hostname.endsWith(".localhost")) throw new ErrorResponse("Local preview URLs are not allowed.", {
			errcode: ErrorCode.Forbidden
		});

		const allowedHosts = configuration.media.previewUrl.allowedHosts;

		if (allowedHosts.length > 0 && !allowedHosts.some((allowed) => hostname === allowed.toLowerCase() || hostname.endsWith(`.${allowed.toLowerCase()}`))) throw new ErrorResponse("This preview host is not allowed.", {
			errcode: ErrorCode.Forbidden
		});

		let addresses: LookupAddress[];

		try {
			addresses = await lookup(hostname, {
				all: true,
				verbatim: true
			});
		} catch (error) {
			throw new ErrorResponse("Could not resolve the preview host.", {
				errcode: ErrorCode.NotFound,
				cause: error
			});
		}

		if (addresses.length === 0) throw new ErrorResponse("Could not resolve the preview host.", {
			errcode: ErrorCode.NotFound
		});

		for (const address of addresses) {
			if (Media.isPrivateAddress(address.address)) throw new ErrorResponse("Private preview URLs are not allowed.", {
				errcode: ErrorCode.Forbidden
			});
		}
	};

	private static isPrivateAddress(address: string): boolean {
		const version = isIP(address);

		if (version === 4) return blockedIpv4.check(address, "ipv4");

		if (version === 6) {
			const normalized = address.toLowerCase();

			const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);

			if (mappedDotted?.[1]) return Media.isPrivateAddress(mappedDotted[1]);

			const mappedHexadecimal = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(normalized);

			if (mappedHexadecimal?.[1] && mappedHexadecimal[2]) {
				const high = parseInt(mappedHexadecimal[1], 16);
				const low = parseInt(mappedHexadecimal[2], 16);

				return Media.isPrivateAddress(`${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`);
			}

			return blockedIpv6.check(normalized, "ipv6");
		}

		return true;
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