import { serverEnv } from "@cap/env";
import type { User } from "@cap/web-domain";
import {
	artifactBucket,
	artifactPreviewIndexKey,
	artifactPreviewPrefix,
	loadArtifactMeta,
	writeArtifactMeta,
} from "@/lib/artifacts/store";
import { parsePagesIndex } from "@/lib/video-materials/pages";
import { readText } from "@/lib/video-materials/storage";
import { startWhisperTask } from "@/lib/whisper";

interface ArtifactPreviewPayload {
	userId: string;
	artifactId: string;
}

const POLL_INTERVAL_MS = 5_000;
const POLLS = 60;

/** Page images of a generated deck or document, through the same task that
 * renders meeting materials. */
export async function artifactPreviewWorkflow(payload: ArtifactPreviewPayload) {
	"use workflow";

	const pages = await renderPreview(payload.userId, payload.artifactId);
	await finishPreview(payload.userId, payload.artifactId, pages);
	return { success: pages > 0, message: `${pages} preview pages` };
}

const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

async function renderPreview(userId: string, artifactId: string) {
	"use step";

	const env = serverEnv();
	if (!env.WHISPER_CLUSTER_ARN || !env.WHISPER_TASK_DEFINITION_ARN) return 0;
	const bucket = await artifactBucket(userId as User.UserId);
	const meta = await loadArtifactMeta(bucket, userId, artifactId);
	if (!meta) return 0;
	const indexKey = artifactPreviewIndexKey(userId, artifactId);

	await startWhisperTask({
		bucket: env.CAP_AWS_BUCKET,
		inputKey: meta.fileKey,
		outputKey: indexKey,
		environment: {
			TASK_MODE: "render-pages",
			PAGES_PREFIX: artifactPreviewPrefix(userId, artifactId),
		},
	});
	for (let attempt = 0; attempt < POLLS; attempt++) {
		await wait(POLL_INTERVAL_MS);
		const index = parsePagesIndex(await readText(bucket, indexKey));
		if (index) return index.pages.length;
	}
	return 0;
}

async function finishPreview(
	userId: string,
	artifactId: string,
	pages: number,
) {
	"use step";

	const bucket = await artifactBucket(userId as User.UserId);
	const meta = await loadArtifactMeta(bucket, userId, artifactId);
	if (!meta) return;
	await writeArtifactMeta(bucket, userId, {
		...meta,
		preview: { status: pages > 0 ? "ready" : "failed", pages },
	});
}
