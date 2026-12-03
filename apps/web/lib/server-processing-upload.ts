import "server-only";

import { db } from "@cap/database";
import type { getCurrentUser } from "@cap/database/auth/session";
import { nanoId } from "@cap/database/helpers";
import { videos, videoUploads } from "@cap/database/schema";
import { getNewVideoPublic } from "@cap/database/video-sharing-default";
import { userIsPro } from "@cap/utils";
import { Storage as StorageService } from "@cap/web-backend";
import {
	type Folder,
	type Organisation,
	type Storage,
	Video,
} from "@cap/web-domain";
import { eq } from "drizzle-orm";
import { Effect, Option, Schedule } from "effect";
import { revalidatePath } from "next/cache";
import { requirePersonalFolder } from "@/actions/folders/require-personal-folder";
import { requireOrganizationAccess } from "@/actions/organization/authorization";
import { runPromise } from "@/lib/server";
import { startVideoProcessingWorkflow } from "@/lib/video-processing";
import { decodeStorageVideo } from "@/lib/video-storage";
import { isVideoStorageKey } from "@/lib/video-storage-key";

/**
 * Uploads processed on the server: the client puts the original file at
 * rawFileKey, then processing turns it into the recording. Shared by the web
 * uploader (as server actions) and the MCP server, which pass the user they
 * have authenticated.
 */

type UploadingUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

export interface CreateForProcessingResult {
	id: Video.VideoId;
	rawFileKey: string;
	bucketId: string | null;
	storageIntegrationId: string | null;
	uploadTarget: Storage.UploadTarget;
	presignedPostData: {
		url: string;
		fields: Record<string, string>;
	} | null;
}

export async function createServerProcessingUpload(
	user: UploadingUser,
	{
		duration,
		title,
		resolution,
		folderId,
		orgId,
	}: {
		duration?: number;
		title?: string;
		resolution?: string;
		folderId?: Folder.FolderId;
		orgId: Organisation.OrganisationId;
	},
): Promise<CreateForProcessingResult> {
	// Free-tier length cap. `duration` here is client-supplied metadata sent at
	// upload-start, so it is only authoritative when a positive value is given
	// (instant recordings legitimately start with 0/unknown duration). A
	// positive declared duration over the cap is rejected up-front; the real
	// duration is only known at finalize, which is where the cap must ultimately
	// be enforced.
	if (
		!userIsPro(user) &&
		typeof duration === "number" &&
		Number.isFinite(duration) &&
		duration > 300
	) {
		throw new Error("upgrade_required");
	}

	await requireOrganizationAccess(user.id, orgId);
	if (folderId) await requirePersonalFolder(user.id, orgId, folderId);

	const videoId = Video.VideoId.make(nanoId());

	const date = new Date();
	const formattedDate = `${date.getDate()} ${date.toLocaleString("default", {
		month: "long",
	})} ${date.getFullYear()}`;

	const rawFileKey = `${user.id}/${videoId}/raw-upload.mp4`;
	const videoTitle =
		title?.trim().slice(0, 255) || `Cap Upload - ${formattedDate}`;

	const uploadResult = await StorageService.createUploadTargetForUser(
		user.id,
		rawFileKey,
		{
			contentType: "video/mp4",
			videoTitle,
			method: "put",
			fields: {
				"x-amz-meta-userid": user.id,
				"x-amz-meta-duration": duration?.toString() ?? "",
				"x-amz-meta-resolution": resolution ?? "",
			},
		},
		orgId,
	).pipe(runPromise);

	await db().transaction(async (tx) => {
		await tx.insert(videos).values({
			id: videoId,
			name: videoTitle,
			ownerId: user.id,
			orgId,
			source: { type: "webMP4" as const },
			bucket: Option.getOrNull(uploadResult.bucketId),
			storageIntegrationId: Option.getOrNull(uploadResult.storageIntegrationId),
			public: await getNewVideoPublic(orgId),
			...(folderId ? { folderId } : {}),
		});

		await tx.insert(videoUploads).values({
			videoId,
			mode: "singlepart",
			phase: "uploading",
			processingProgress: 0,
			rawFileKey,
		});
	});

	revalidatePath("/dashboard/caps");
	revalidatePath("/dashboard/folder");
	revalidatePath("/dashboard/spaces");

	return {
		id: videoId,
		rawFileKey,
		bucketId: Option.getOrNull(uploadResult.bucketId),
		storageIntegrationId: Option.getOrNull(uploadResult.storageIntegrationId),
		uploadTarget: uploadResult.upload,
		presignedPostData:
			uploadResult.upload.type === "s3Post"
				? {
						url: uploadResult.upload.url,
						fields: uploadResult.upload.fields,
					}
				: null,
	};
}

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
	user: Pick<UploadingUser, "id">,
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
