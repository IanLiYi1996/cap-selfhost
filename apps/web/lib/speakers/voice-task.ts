import { nanoId } from "@cap/database/helpers";
import type { videos } from "@cap/database/schema";
import { serverEnv } from "@cap/env";
import { resolveRecordingObjectKey } from "@cap/web-backend/src/Storage/recording-output";
import { Option } from "effect";
import { isMediaTaskConfigured, startMediaTask } from "@/lib/media-tasks";
import { type VoiceFiles, voiceFiles } from "@/lib/speakers/voice-files";
import { pickWindows, type Voiceprint } from "@/lib/speakers/voices";
import type { Bucket } from "@/lib/video-materials/storage";
import type { TranscriptCue } from "@/lib/video-qa/transcript";
import { runWorkflowPromise } from "@/lib/workflow-runtime";

type VideoRow = typeof videos.$inferSelect;

const POLL_MS = 5000;
// Suggestions may take 15 minutes in all before another run can start.
const MAX_POLLS = 90;

/** Less alike than this, and the parts of an upload are two people. */
const MIN_LIKENESS = 0.5;

export const voicesConfigured = (): boolean =>
	Boolean(serverEnv().DATABASE_ENCRYPTION_KEY) && isMediaTaskConfigured();

/** The media task only reaches the deployment's own bucket. */
export const voicesAvailable = (video: VideoRow): boolean =>
	!video.isScreenshot &&
	!video.bucket &&
	!video.storageIntegrationId &&
	voicesConfigured();

const wait = (ms: number) =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

type Answer = {
	voices: Record<string, Voiceprint>;
	likeness?: Record<string, number>;
	unreadable?: boolean;
};

async function askTask(
	files: VoiceFiles,
	request: {
		source: string;
		/** Start times in seconds; null for all speech in the recording. */
		windows: Record<string, number[] | null>;
	},
	owner: string,
): Promise<Answer> {
	const folder = `system/voiceprints/${owner}/${nanoId()}`;
	const inputKey = `${folder}/in.json`;
	const outputKey = `${folder}/out.json`;
	try {
		await files.write(inputKey, JSON.stringify(request));
		await startMediaTask({
			bucket: serverEnv().CAP_AWS_BUCKET,
			inputKey,
			outputKey,
			mode: "speaker-embeddings",
		});
		for (let poll = 0; poll < MAX_POLLS; poll++) {
			await wait(POLL_MS);
			const answer = await files.read(outputKey).catch(() => null);
			if (answer) return JSON.parse(answer) as Answer;
		}
		throw new Error("The voice task gave no answer");
	} finally {
		await Promise.allSettled([inputKey, outputKey].map(files.remove));
	}
}

/**
 * Voices of the labels that speak long enough. Call it inside one workflow
 * step that also uses the result: whatever a step returns is recorded.
 */
export async function computeVoices(
	video: VideoRow,
	bucket: Bucket,
	cues: TranscriptCue[],
	labels?: string[],
): Promise<Record<string, Voiceprint>> {
	const windows = pickWindows(cues, labels);
	if (Object.keys(windows).length === 0) return {};
	const source = resolveRecordingObjectKey(
		video,
		`${video.ownerId}/${video.id}/result.mp4`,
	);
	const exists = await bucket
		.headObject(source)
		.pipe(runWorkflowPromise)
		.then(
			() => true,
			() => false,
		);
	if (!exists) return {};
	const files: VoiceFiles = {
		read: async (key) =>
			Option.getOrNull(await bucket.getObject(key).pipe(runWorkflowPromise)),
		write: (key, body, contentType = "application/json") =>
			bucket.putObject(key, body, { contentType }).pipe(runWorkflowPromise),
		remove: (key) => bucket.deleteObject(key).pipe(runWorkflowPromise),
	};
	return (await askTask(files, { source, windows }, video.id)).voices;
}

export const uploadKey = (uploadId: string) =>
	`system/voiceprints/uploads/${uploadId}/audio`;

/** The voice in an uploaded file, which is deleted. Same rule about steps. */
export async function computeUploadedVoice(
	uploadId: string,
): Promise<
	{ voice: Voiceprint } | { reason: "short" | "mixed" | "unreadable" }
> {
	const files = voiceFiles();
	const source = uploadKey(uploadId);
	try {
		const { voices, likeness, unreadable } = await askTask(
			files,
			{ source, windows: { voice: null } },
			"uploads",
		);
		if (unreadable) return { reason: "unreadable" };
		if (!voices.voice) return { reason: "short" };
		return (likeness?.voice ?? 1) < MIN_LIKENESS
			? { reason: "mixed" }
			: { voice: voices.voice };
	} finally {
		await files.remove(source).catch(() => {});
	}
}
