import { db } from "@cap/database";
import { videos } from "@cap/database/schema";
import { Storage as StorageService } from "@cap/web-backend";
import type { Video } from "@cap/web-domain";
import { eq } from "drizzle-orm";
import { Effect, Schedule } from "effect";
import { runPromise } from "@/lib/server";
import { startVideoProcessingWorkflow } from "@/lib/video-processing";
import { decodeStorageVideo } from "@/lib/video-storage";
import { isVideoStorageKey } from "@/lib/video-storage-key";

/** Starts processing a server-processed upload once its file is in place. */

async function verifyRawFileUploaded(
	video: typeof videos.$inferSelect,
	rawFileKey: string,
) {
	const [bucket] = await StorageService.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runPromise);
	const head = await bucket
		.headObject(rawFileKey)
		.pipe(
			Effect.retry({ times: 3, schedule: Schedule.exponential("100 millis") }),
			runPromise,
		);

	if ((head.ContentLength ?? 0) <= 0) {
		throw new Error("Uploaded video file is empty");
	}
}

export async function startServerProcessing(
	user: { id: (typeof videos.$inferSelect)["ownerId"] },
	{
		videoId,
		rawFileKey,
		bucketId,
	}: {
		videoId: Video.VideoId;
		rawFileKey: string;
		bucketId: string | null;
	},
): Promise<{ success: boolean }> {
	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId));

	if (!video) throw new Error("Video not found");
	if (video.ownerId !== user.id) throw new Error("Unauthorized");
	if (!isVideoStorageKey(video, rawFileKey)) {
		throw new Error("Upload file does not belong to this video");
	}
	if ((video.bucket ?? null) !== (bucketId ?? null)) {
		throw new Error("Upload bucket does not match this video");
	}

	await verifyRawFileUploaded(video, rawFileKey);

	await startVideoProcessingWorkflow({
		videoId,
		userId: user.id,
		rawFileKey,
		bucketId,
		processingMessage: "Starting video processing...",
		startFailureMessage: "Video processing could not start.",
	});

	return { success: true };
}
