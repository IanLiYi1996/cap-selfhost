import "server-only";

import { randomUUID } from "node:crypto";
import { db } from "@cap/database";
import { users, videos, videoUploads } from "@cap/database/schema";
import { Storage } from "@cap/web-backend";
import { type Organisation, Video } from "@cap/web-domain";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { start } from "workflow/api";
import { queueKnowledgeIndex } from "@/lib/knowledge/queue";
import { searchKnowledge } from "@/lib/knowledge/search";
import { isKnowledgeEnabled } from "@/lib/knowledge/store";
import { startServerProcessing } from "@/lib/server-processing-start";
import { createServerProcessingUpload } from "@/lib/server-processing-upload";
import { materialKind } from "@/lib/video-materials/extract";
import {
	MAX_MATERIAL_BYTES,
	materialTextKey,
	safeFileName,
} from "@/lib/video-materials/manifest";
import {
	listMaterials,
	loadMaterialsAccess,
	materialDownloadUrl,
	uploadMaterial,
} from "@/lib/video-materials/materials";
import { readText } from "@/lib/video-materials/storage";
import type { Viewer } from "@/lib/video-qa/access";
import { decodeStorageVideo } from "@/lib/video-storage";
import { materialProcessingWorkflow } from "@/workflows/material-processing";
import { mcpIssuer } from "./mcp-auth";
import { runPromise } from "./server";

/**
 * Files for agents over MCP. Uploads and downloads never pass through the MCP
 * request: tools hand out presigned URLs, the agent moves the bytes with an
 * HTTP client (curl), and a second tool call finishes the upload.
 */

/** A message the agent should see as is. */
export class McpToolError extends Error {
	override name = "McpToolError";
}

const URL_LIFETIME_SECONDS = 60 * 60;
const MAX_TEXT_PAGE = 20_000;

const capUrl = (id: string, seconds?: number | null) =>
	`${mcpIssuer()}/s/${id}${typeof seconds === "number" ? `?t=${Math.floor(seconds)}` : ""}`;

const validId = (id: string) => /^[A-Za-z0-9_-]{5,128}$/.test(id);

export async function loadMcpViewer(userId: string): Promise<Viewer> {
	const [row] = await db()
		.select()
		.from(users)
		.where(eq(users.id, userId as Viewer["id"]))
		.limit(1);
	if (!row) throw new McpToolError("Your Cap account was not found.");
	return row;
}

const ownedVideo = async (viewer: Viewer, id: string) => {
	if (!validId(id)) return null;
	const [video] = await db()
		.select()
		.from(videos)
		.where(
			and(eq(videos.id, Video.VideoId.make(id)), eq(videos.ownerId, viewer.id)),
		)
		.limit(1);
	return video ?? null;
};

const downloadName = (title: string, extension: string) => {
	const printable = [...title]
		.map((char) => ((char.codePointAt(0) ?? 0) < 32 ? " " : char))
		.join("");
	const cleaned = printable
		.replace(/[\\/:*?"<>|]+/g, " ")
		.trim()
		.slice(0, 100);
	return `${cleaned || "recording"}.${extension}`;
};

export async function getMcpDownloads(viewer: Viewer, id: string) {
	const video = await ownedVideo(viewer, id);
	if (!video) return null;
	const decoded = decodeStorageVideo(video);
	const [bucket] = await Storage.getAccessForVideo(decoded).pipe(runPromise);
	const source = Video.Video.getSource(decoded);
	const videoKey =
		source instanceof Video.Mp4Source
			? source.getFileKey()
			: `${video.ownerId}/${video.id}/result.mp4`;
	const exists = (key: string) =>
		bucket.headObject(key).pipe(
			Effect.as(true),
			Effect.catchAll(() => Effect.succeed(false)),
			runPromise,
		);
	const sign = (key: string, name: string) =>
		bucket
			.getSignedDownloadUrl(key, name, { expiresIn: URL_LIFETIME_SECONDS })
			.pipe(runPromise);

	const files: { kind: string; fileName: string; url: string }[] = [];
	if (await exists(videoKey)) {
		const fileName = downloadName(video.name, "mp4");
		files.push({
			kind: "video",
			fileName,
			url: await sign(videoKey, fileName),
		});
	}
	const vttKey = `${video.ownerId}/${video.id}/transcription.vtt`;
	if (await exists(vttKey)) {
		const fileName = downloadName(video.name, "vtt");
		files.push({
			kind: "transcript",
			fileName,
			url: await sign(vttKey, fileName),
		});
	}
	return {
		id: video.id,
		title: video.name,
		url: capUrl(video.id),
		expiresInSeconds: URL_LIFETIME_SECONDS,
		files,
		note: files.some((file) => file.kind === "video")
			? "Download with an HTTP client, e.g. curl -L -o <file> <url>. Links expire after an hour."
			: "The video file is not ready yet (still uploading or processing). Try again later.",
	};
}

export async function createMcpUpload(
	viewer: Viewer,
	input: { title?: string },
) {
	const orgId =
		viewer.activeOrganizationId as Organisation.OrganisationId | null;
	if (!orgId) {
		throw new McpToolError(
			"Choose an organization in Cap first: open Cap in a browser and pick one.",
		);
	}
	const created = await createServerProcessingUpload(viewer, {
		orgId,
		title: input.title,
	});
	const target = created.uploadTarget;
	if (target.type !== "put") {
		throw new McpToolError(
			"This Cap's storage only takes uploads from the browser.",
		);
	}
	const headers = target.headers ?? {};
	const headerFlags = Object.entries(headers)
		.map(([name, value]) => `-H "${name}: ${value}"`)
		.join(" ");
	return {
		id: created.id,
		upload: { method: "PUT", url: target.url, headers },
		expiresInSeconds: URL_LIFETIME_SECONDS,
		next: `Upload the file, then call caps_upload_complete with id ${created.id}.`,
		curl: `curl --fail -X PUT ${headerFlags} --upload-file <path-to-video> "${target.url}"`,
	};
}

export async function completeMcpUpload(viewer: Viewer, id: string) {
	if (!validId(id)) return null;
	const [row] = await db()
		.select({ video: videos, upload: videoUploads })
		.from(videos)
		.innerJoin(videoUploads, eq(videoUploads.videoId, videos.id))
		.where(
			and(eq(videos.id, Video.VideoId.make(id)), eq(videos.ownerId, viewer.id)),
		)
		.limit(1);
	if (!row?.upload.rawFileKey) return null;
	if (row.upload.phase !== "uploading") {
		return { id, status: row.upload.phase, url: capUrl(id) };
	}
	try {
		await startServerProcessing(viewer, {
			videoId: row.video.id,
			rawFileKey: row.upload.rawFileKey,
			bucketId: row.video.bucket ?? null,
		});
	} catch (error) {
		console.error(`[mcp] ${id}: could not start processing`, error);
		throw new McpToolError(
			"The file is not there yet or is empty. Upload it to the URL from caps_upload_start first.",
		);
	}
	return {
		id,
		status: "processing",
		url: capUrl(id),
		note: "Cap is processing the recording, then transcribes and summarizes it. Check progress with caps_get.",
	};
}

const viewerAccess = async (viewer: Viewer, capId: string) => {
	if (!validId(capId)) return null;
	const access = await loadMaterialsAccess(
		Video.VideoId.make(capId),
		viewer.id,
		viewer,
	);
	return access.status === "ok" ? access : null;
};

export async function listMcpMaterials(viewer: Viewer, capId: string) {
	const access = await viewerAccess(viewer, capId);
	if (!access) return null;
	const materials = await listMaterials(access.bucket, access.video);
	return {
		capId,
		canAdd: access.canManage,
		materials: await Promise.all(
			materials.map(async (material) => ({
				id: material.id,
				name: material.name,
				kind: material.kind,
				sizeBytes: material.size,
				status: material.status,
				uploadedAt: material.uploadedAt,
				downloadUrl:
					material.status === "failed"
						? null
						: await materialDownloadUrl(
								access.bucket,
								access.video,
								material.id,
							),
			})),
		),
	};
}

export async function getMcpMaterialText(
	viewer: Viewer,
	input: { capId: string; materialId: string; offset?: number },
) {
	const access = await viewerAccess(viewer, input.capId);
	if (!access) return null;
	const material = (await listMaterials(access.bucket, access.video)).find(
		(entry) => entry.id === input.materialId,
	);
	if (!material) return null;
	const text =
		(await readText(
			access.bucket,
			materialTextKey(access.video.ownerId, access.video.id, material.id),
		)) ?? "";
	const offset = Math.max(0, Math.floor(input.offset ?? 0));
	const page = text.slice(offset, offset + MAX_TEXT_PAGE);
	return {
		capId: input.capId,
		materialId: material.id,
		name: material.name,
		totalChars: text.length,
		offset,
		text: page,
		nextOffset:
			offset + page.length < text.length ? offset + page.length : null,
	};
}

const stagingKey = (
	ownerId: string,
	videoId: string,
	uploadId: string,
	fileName: string,
) =>
	`${ownerId}/${videoId}/materials-staging/${uploadId}/${safeFileName(fileName)}`;

export async function createMcpMaterialUpload(
	viewer: Viewer,
	input: { capId: string; fileName: string; sizeBytes?: number },
) {
	const access = await viewerAccess(viewer, input.capId);
	if (!access) return null;
	if (!access.canManage) {
		throw new McpToolError(
			"Only the recording's owner and members of its organization can add materials.",
		);
	}
	if (!materialKind(input.fileName)) {
		throw new McpToolError(
			"Only PDF, Word, PowerPoint, Excel, HTML, Markdown, text, CSV and JSON files are supported.",
		);
	}
	if ((input.sizeBytes ?? 0) > MAX_MATERIAL_BYTES) {
		throw new McpToolError(
			`Materials can be at most ${MAX_MATERIAL_BYTES / 1024 / 1024} MB.`,
		);
	}
	const uploadId = randomUUID();
	const key = stagingKey(
		access.video.ownerId,
		access.video.id,
		uploadId,
		input.fileName,
	);
	const contentType = "application/octet-stream";
	const url = await access.bucket
		.getPresignedPutUrl(
			key,
			{ ContentType: contentType },
			{ expiresIn: URL_LIFETIME_SECONDS },
		)
		.pipe(runPromise);
	return {
		capId: input.capId,
		uploadId,
		fileName: input.fileName,
		upload: { method: "PUT", url, headers: { "Content-Type": contentType } },
		expiresInSeconds: URL_LIFETIME_SECONDS,
		next: "Upload the file, then call caps_material_upload_complete with capId, uploadId and fileName.",
		curl: `curl --fail -X PUT -H "Content-Type: ${contentType}" --upload-file <path-to-file> "${url}"`,
	};
}

export async function completeMcpMaterialUpload(
	viewer: Viewer,
	input: { capId: string; uploadId: string; fileName: string },
) {
	const access = await viewerAccess(viewer, input.capId);
	if (!access) return null;
	if (!access.canManage || !/^[0-9a-f-]{36}$/.test(input.uploadId)) {
		throw new McpToolError("That upload was not found.");
	}
	const key = stagingKey(
		access.video.ownerId,
		access.video.id,
		input.uploadId,
		input.fileName,
	);
	const signed = await access.bucket
		.getInternalSignedObjectUrl(key)
		.pipe(runPromise);
	const response = await fetch(signed);
	if (!response.ok) {
		throw new McpToolError(
			"The file is not there yet. Upload it to the URL from caps_material_upload_start first.",
		);
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	try {
		const outcome = await uploadMaterial(
			access.bucket,
			access.video,
			viewer.id,
			new File([bytes], input.fileName),
		);
		if (!outcome.ok) throw new McpToolError(outcome.error);
		if (outcome.material.status === "processing") {
			await start(materialProcessingWorkflow, [
				{ videoId: access.video.id, materialId: outcome.material.id },
			]).catch((error) =>
				console.error(
					`[mcp] ${access.video.id}: could not start processing ${outcome.material.id}`,
					error,
				),
			);
		}
		await queueKnowledgeIndex(access.video.id);
		return {
			capId: input.capId,
			materialId: outcome.material.id,
			name: outcome.material.name,
			status: outcome.material.status,
		};
	} finally {
		await access.bucket
			.deleteObject(key)
			.pipe(runPromise)
			.catch(() => {});
	}
}

export async function searchMcpKnowledge(viewer: Viewer, query: string) {
	const trimmed = query.trim();
	if (trimmed.length < 2 || trimmed.length > 300) {
		throw new McpToolError("Query must be 2 to 300 characters.");
	}
	if (!isKnowledgeEnabled()) {
		throw new McpToolError("Knowledge search is not set up on this Cap.");
	}
	const orgId = viewer.activeOrganizationId;
	if (!orgId) {
		throw new McpToolError("Choose an organization in Cap first.");
	}
	const { groups } = await searchKnowledge({
		orgId,
		query: trimmed,
		topK: 40,
		perMeeting: 3,
		viewer,
	});
	return {
		query: trimmed,
		meetings: groups.map((group) => ({
			id: group.videoId,
			title: group.title,
			recordedAt: group.recordedAt,
			url: capUrl(group.videoId),
			results: group.results.map((result) => ({
				kind: result.kind,
				label: result.label,
				snippet: result.snippet,
				startSeconds: result.start,
				materialName: result.materialName,
				page: result.page,
				url: new URL(result.href, mcpIssuer()).toString(),
			})),
		})),
	};
}
