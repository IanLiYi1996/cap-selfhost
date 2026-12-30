import { db } from "@cap/database";
import { videos } from "@cap/database/schema";
import { Storage } from "@cap/web-backend/src/Storage/index";
import { resolveRecordingObjectKey } from "@cap/web-backend/src/Storage/recording-output";
import type { Video } from "@cap/web-domain";
import { eq } from "drizzle-orm";
import { Option } from "effect";
import { decodeStorageVideo } from "@/lib/video-storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";

/**
 * A recording's sound and captions. Listening takes minutes: compare `version`
 * afterwards, or a voice may be put to a label that means somebody else.
 */
export async function readRecording(videoId: string) {
	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	if (!video) return null;
	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);
	const folder = `${video.ownerId}/${videoId}`;
	const stored = await bucket
		.getObject(`${folder}/transcription.vtt`)
		.pipe(runWorkflowPromise);
	const vtt = Option.getOrElse(stored, () => "");
	return {
		video,
		bucket,
		vtt,
		// An edit moves the names and the media first and the captions after.
		settled:
			video.transcriptionStatus === "COMPLETE" &&
			!video.metadata?.editProcessing?.resultCommitted,
		version: JSON.stringify([
			resolveRecordingObjectKey(video, `${folder}/result.mp4`),
			vtt,
		]),
	};
}

export async function isUnchanged(
	videoId: string,
	version: string,
): Promise<boolean> {
	const now = await readRecording(videoId);
	return Boolean(now?.settled) && now?.version === version;
}
