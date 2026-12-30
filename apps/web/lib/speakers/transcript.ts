import { Option } from "effect";
import { nameSpeakers } from "@/lib/speakers/labels";
import { loadSpeakerNames } from "@/lib/speakers/store";
import type { Bucket } from "@/lib/video-materials/storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";

type VideoKey = { id: string; ownerId: string };

const prefix = (video: VideoKey) => `${video.ownerId}/${video.id}/`;

/**
 * The stored transcript keeps its "Speaker A:" labels; everything that shows
 * it to a person or a model reads it through here.
 */
export async function withSpeakerNames(
	videoId: string,
	vtt: string,
): Promise<string> {
	try {
		return nameSpeakers(vtt, await loadSpeakerNames(videoId));
	} catch (error) {
		console.warn(
			`[speakers] ${videoId}: could not read names`,
			error instanceof Error ? error.name : "",
		);
		return vtt;
	}
}

/** The object a download link should point to; null without a transcript. */
export async function transcriptDownloadKey(
	bucket: Bucket,
	video: VideoKey,
): Promise<string | null> {
	const key = `${prefix(video)}transcription.vtt`;
	const stored = await bucket.getObject(key).pipe(runWorkflowPromise);
	if (Option.isNone(stored)) return null;
	const named = await withSpeakerNames(video.id, stored.value);
	if (named === stored.value) return key;
	const copy = `${prefix(video)}named-transcript.vtt`;
	await bucket
		.putObject(copy, named, { contentType: "text/vtt" })
		.pipe(runWorkflowPromise);
	return copy;
}

/** Translations and download copies hold the names they were made with. */
export async function deleteTranslations(
	bucket: Bucket,
	video: VideoKey,
): Promise<void> {
	const lists = await Promise.all(
		["transcription.", "translation-status/", "named-transcript.vtt"].map(
			(name) =>
				bucket
					.listObjects({ prefix: `${prefix(video)}${name}` })
					.pipe(runWorkflowPromise),
		),
	);
	const stale = lists
		.flatMap((list) => list.Contents ?? [])
		.flatMap(({ Key }) =>
			Key && !/\/transcription\.(vtt|edit\..*)$/.test(Key) ? [{ Key }] : [],
		);
	if (stale.length > 0) {
		await bucket.deleteObjects(stale).pipe(runWorkflowPromise);
	}
}
