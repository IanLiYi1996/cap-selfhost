import { randomUUID } from "node:crypto";
import { Storage } from "@cap/web-backend";
import type { User } from "@cap/web-domain";
import { runPromise } from "@/lib/server";
import { type Bucket, readText } from "@/lib/video-materials/storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";
import { type ArtifactKind, artifactFileKey } from "./keys";
import type { DocumentSpec } from "./spec";

export { type ArtifactKind, artifactFileKey, artifactKindFor } from "./keys";

/**
 * Files the Q&A makes. Each belongs to the person it was made for and lives
 * under artifacts/<userId>/<id>/ in their bucket; the key is derived from the
 * session, so an id alone never reaches someone else's file.
 */

export type ArtifactContext =
	| { kind: "video"; videoId: string }
	| { kind: "knowledge"; orgId: string }
	| { kind: "export"; videoId: string | null };

export type ArtifactMeta = {
	version: 1;
	id: string;
	title: string;
	kind: ArtifactKind;
	fileName: string;
	fileKey: string;
	contentType: string;
	size: number;
	/** Slides or sheets. */
	parts: number | null;
	createdAt: string;
	basedOn: string | null;
	revision: number;
	context: ArtifactContext;
	preview: { status: "none" | "pending" | "ready" | "failed"; pages: number };
};

export const ARTIFACT_ID = /^[0-9a-f-]{36}$/;

const base = (userId: string, id: string) => `artifacts/${userId}/${id}`;
export const artifactMetaKey = (userId: string, id: string) =>
	`${base(userId, id)}/meta.json`;
export const artifactSpecKey = (userId: string, id: string) =>
	`${base(userId, id)}/spec.json`;
export const artifactPreviewIndexKey = (userId: string, id: string) =>
	`${base(userId, id)}/preview/pages.v1.json`;
export const artifactPreviewPrefix = (userId: string, id: string) =>
	`${base(userId, id)}/preview/`;

/** Always the user's own default bucket, so their files stay reachable
 * whichever organization is active. */
export async function artifactBucket(userId: User.UserId): Promise<Bucket> {
	const { access } =
		await Storage.getS3WritableAccessForUser(userId).pipe(runPromise);
	return access;
}

export function parseArtifactMeta(raw: string | null): ArtifactMeta | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as ArtifactMeta;
		return value?.version === 1 && typeof value.id === "string" ? value : null;
	} catch {
		return null;
	}
}

export async function loadArtifactMeta(
	bucket: Bucket,
	userId: string,
	id: string,
): Promise<ArtifactMeta | null> {
	if (!ARTIFACT_ID.test(id)) return null;
	return parseArtifactMeta(await readText(bucket, artifactMetaKey(userId, id)));
}

export async function loadArtifactSpec(
	bucket: Bucket,
	userId: string,
	id: string,
): Promise<DocumentSpec | null> {
	if (!ARTIFACT_ID.test(id)) return null;
	const raw = await readText(bucket, artifactSpecKey(userId, id));
	if (!raw) return null;
	try {
		return JSON.parse(raw) as DocumentSpec;
	} catch {
		return null;
	}
}

export async function writeArtifactMeta(
	bucket: Bucket,
	userId: string,
	meta: ArtifactMeta,
) {
	await bucket
		.putObject(artifactMetaKey(userId, meta.id), JSON.stringify(meta), {
			contentType: "application/json",
		})
		.pipe(runWorkflowPromise);
}

export async function saveArtifact(options: {
	bucket: Bucket;
	userId: string;
	title: string;
	kind: ArtifactKind;
	fileName: string;
	contentType: string;
	data: Uint8Array;
	parts: number | null;
	context: ArtifactContext;
	spec?: DocumentSpec;
	basedOn?: ArtifactMeta | null;
	previewable?: boolean;
}): Promise<ArtifactMeta> {
	const id = randomUUID();
	const { bucket, userId } = options;
	const fileKey = artifactFileKey(userId, id, options.fileName);
	await bucket
		.putObject(fileKey, options.data, {
			contentType: options.contentType,
		})
		.pipe(runWorkflowPromise);
	if (options.spec) {
		await bucket
			.putObject(artifactSpecKey(userId, id), JSON.stringify(options.spec), {
				contentType: "application/json",
			})
			.pipe(runWorkflowPromise);
	}
	const meta: ArtifactMeta = {
		version: 1,
		id,
		title: options.title,
		kind: options.kind,
		fileName: options.fileName,
		fileKey,
		contentType: options.contentType,
		size: options.data.byteLength,
		parts: options.parts,
		createdAt: new Date().toISOString(),
		basedOn: options.basedOn?.id ?? null,
		revision: (options.basedOn?.revision ?? 0) + 1,
		context: options.context,
		preview: { status: options.previewable ? "pending" : "none", pages: 0 },
	};
	await writeArtifactMeta(bucket, userId, meta);
	return meta;
}

export const isPreviewable = (kind: ArtifactKind) =>
	kind === "pptx" || kind === "docx";
