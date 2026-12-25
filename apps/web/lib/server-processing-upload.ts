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
import { Option } from "effect";
import { revalidatePath } from "next/cache";
import { requirePersonalFolder } from "@/actions/folders/require-personal-folder";
import { requireOrganizationAccess } from "@/actions/organization/authorization";
import {
	type AudioUploadExtension,
	audioContentType,
	secondAudioKey,
} from "@/lib/audio-upload-types";
import { runPromise } from "@/lib/server";

/**
 * Uploads processed on the server: the client puts the original file at
 * rawFileKey, then processing turns it into the recording (see
 * server-processing-start.ts). Shared by the web uploader (as server actions)
 * and the MCP server, which pass the user they have authenticated.
 */

type UploadingUser = NonNullable<Awaited<ReturnType<typeof getCurrentUser>>>;

export interface CreateForProcessingResult {
	id: Video.VideoId;
	rawFileKey: string;
	bucketId: string | null;
	storageIntegrationId: string | null;
	uploadTarget: Storage.UploadTarget;
	/** Where the second file of a two-file audio upload goes. */
	secondUpload: {
		rawFileKey: string;
		uploadTarget: Storage.UploadTarget;
	} | null;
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
		audio,
		secondAudio,
	}: {
		duration?: number;
		title?: string;
		resolution?: string;
		folderId?: Folder.FolderId;
		orgId: Organisation.OrganisationId;
		/** An audio file, which processing puts over a black picture. */
		audio?: AudioUploadExtension;
		/** A second audio file, mixed with the first. */
		secondAudio?: AudioUploadExtension;
	},
): Promise<CreateForProcessingResult> {
	if (secondAudio && !audio) throw new Error("A second file needs audio");
	if (!userIsPro(user)) throw new Error("upgrade_required");

	await requireOrganizationAccess(user.id, orgId);
	if (folderId) await requirePersonalFolder(user.id, orgId, folderId);

	const videoId = Video.VideoId.make(nanoId());

	const date = new Date();
	const formattedDate = `${date.getDate()} ${date.toLocaleString("default", {
		month: "long",
	})} ${date.getFullYear()}`;

	const rawFileKey = `${user.id}/${videoId}/raw-upload.${audio ?? "mp4"}`;
	const videoTitle =
		title?.trim().slice(0, 255) || `Cap Upload - ${formattedDate}`;

	const uploadResult = await StorageService.createUploadTargetForUser(
		user.id,
		rawFileKey,
		{
			contentType: audio ? audioContentType(audio) : "video/mp4",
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

	const secondKey =
		audio && secondAudio ? secondAudioKey(rawFileKey, secondAudio) : null;
	const secondTarget =
		secondKey && secondAudio
			? await StorageService.createUploadTargetForUser(
					user.id,
					secondKey,
					{
						contentType: audioContentType(secondAudio),
						videoTitle,
						method: "put",
						fields: { "x-amz-meta-userid": user.id },
					},
					orgId,
				).pipe(runPromise)
			: null;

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
			...(secondKey ? { metadata: { audioMixKey: secondKey } } : {}),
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
		secondUpload:
			secondKey && secondTarget
				? { rawFileKey: secondKey, uploadTarget: secondTarget.upload }
				: null,
		presignedPostData:
			uploadResult.upload.type === "s3Post"
				? {
						url: uploadResult.upload.url,
						fields: uploadResult.upload.fields,
					}
				: null,
	};
}
