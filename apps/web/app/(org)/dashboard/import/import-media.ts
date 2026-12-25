"use client";

import type { Folder, Organisation, Video } from "@cap/web-domain";
import { Option } from "effect";
import { toast } from "sonner";
import { createVideoForServerProcessing } from "@/actions/video/create-for-processing";
import { triggerVideoProcessing } from "@/actions/video/trigger-processing";
import { createVideoAndGetUploadUrl } from "@/actions/video/upload";
import { sendProgressUpdate } from "@/app/(org)/dashboard/caps/components/sendProgressUpdate";
import type { UploadStatus } from "@/app/(org)/dashboard/caps/UploadingContext";
import type { AudioUploadExtension } from "@/lib/audio-upload-types";
import { EffectRuntime } from "@/lib/EffectRuntime";
import { withRpc } from "@/lib/Rpcs";
import { UploadRejectedError, uploadWithTarget } from "@/utils/upload-target";
import {
	getSupportedAudioExtension,
	getSupportedImageContentType,
	isSupportedVideoFile,
} from "./media-file-types";

export { isSupportedMediaFile } from "./media-file-types";

export async function importMediaFile({
	file,
	secondFile,
	folderId,
	orgId,
	setUploadStatus,
}: {
	file: File;
	/** A second audio file, mixed with `file` into one Cap (both sides of a
	 * meeting recorded as separate tracks). */
	secondFile?: File;
	folderId?: Folder.FolderId;
	orgId: Organisation.OrganisationId;
	setUploadStatus: (state: UploadStatus | undefined) => void;
}) {
	if (secondFile) {
		const first = getSupportedAudioExtension(file);
		const second = getSupportedAudioExtension(secondFile);
		if (!first || !second) {
			toast.error("Two files can only be combined when both are audio.");
			return false;
		}
		return await uploadVideoForServerProcessing(
			file,
			folderId,
			orgId,
			setUploadStatus,
			first,
			{ file: secondFile, audio: second },
		);
	}

	const imageContentType = getSupportedImageContentType(file);

	if (imageContentType) {
		return await uploadImageAsScreenshot(
			file,
			imageContentType,
			folderId,
			orgId,
			setUploadStatus,
		);
	}

	const audio = getSupportedAudioExtension(file);
	if (isSupportedVideoFile(file) || audio) {
		return await uploadVideoForServerProcessing(
			file,
			folderId,
			orgId,
			setUploadStatus,
			audio ?? undefined,
		);
	}

	toast.error("Please choose a video, audio or image file.");
	return false;
}

// A retry creates a new Cap, so keeping this one would leave a dead card in the
// library for every failed attempt.
async function deleteFailedImport(videoId: Video.VideoId) {
	try {
		await EffectRuntime.runPromise(withRpc((rpc) => rpc.VideoDelete(videoId)));
	} catch (error) {
		console.error("Failed to delete failed import", error);
	}
}

async function isImageInStorage(videoId: Video.VideoId) {
	const downloadInfo = await EffectRuntime.runPromise(
		withRpc((rpc) => rpc.VideoGetDownloadInfo(videoId)),
	);
	return Option.isSome(downloadInfo);
}

async function uploadImageAsScreenshot(
	file: File,
	contentType: string,
	folderId: Folder.FolderId | undefined,
	orgId: Organisation.OrganisationId,
	setUploadStatus: (state: UploadStatus | undefined) => void,
) {
	const thumbnailUrl = URL.createObjectURL(file);

	try {
		setUploadStatus({ status: "creating" });
		const imageData = await createVideoAndGetUploadUrl({
			isScreenshot: true,
			isUpload: true,
			folderId,
			orgId,
			screenshotContentType: contentType,
		});

		setUploadStatus({
			status: "uploadingVideo",
			capId: imageData.id,
			progress: 0,
			thumbnailUrl,
		});
		let uploadTotal = file.size || 1;
		let uploadedBytes = 0;

		try {
			await uploadWithTarget({
				target: imageData.uploadTarget,
				body: file,
				fileName:
					file.name ||
					(contentType === "image/png"
						? "pasted-image.png"
						: "pasted-image.jpg"),
				onProgress: ({ loaded, total }) => {
					uploadTotal = Math.max(total, file.size, 1);
					uploadedBytes = loaded;
					const percent = (loaded / uploadTotal) * 100;
					setUploadStatus({
						status: "uploadingVideo",
						capId: imageData.id,
						progress: percent,
						thumbnailUrl,
					});
				},
			});
		} catch (uploadError) {
			// Drive lists an object as soon as its upload starts, so storage can only
			// settle a lost response, not overrule an explicit rejection.
			if (
				uploadedBytes < uploadTotal ||
				uploadError instanceof UploadRejectedError ||
				!(await isImageInStorage(imageData.id))
			) {
				await deleteFailedImport(imageData.id);
				throw uploadError;
			}

			console.warn(
				"Upload response was lost but storage has the image; keeping it:",
				uploadError,
			);
		}
		await sendProgressUpdate(imageData.id, uploadTotal, uploadTotal);

		setUploadStatus(undefined);
		toast.success("Image uploaded!");
		return true;
	} catch (err) {
		console.error("Image upload failed", err);
		toast.error("Failed to upload image. Please try again.");
	} finally {
		URL.revokeObjectURL(thumbnailUrl);
	}

	setUploadStatus(undefined);
	return false;
}

async function uploadVideoForServerProcessing(
	file: File,
	folderId: Folder.FolderId | undefined,
	orgId: Organisation.OrganisationId,
	setUploadStatus: (state: UploadStatus | undefined) => void,
	audio?: AudioUploadExtension,
	second?: { file: File; audio: AudioUploadExtension },
) {
	try {
		setUploadStatus({ status: "parsing" });

		let duration: number | undefined;
		let resolution: string | undefined;

		try {
			const parser = await import("@remotion/media-parser");
			const metadata = await parser.parseMedia({
				src: file,
				fields: {
					durationInSeconds: true,
					dimensions: true,
				},
			});

			duration = metadata.durationInSeconds
				? Math.round(metadata.durationInSeconds)
				: undefined;
			resolution = metadata.dimensions
				? `${metadata.dimensions.width}x${metadata.dimensions.height}`
				: undefined;
		} catch (parseError) {
			console.warn(
				"Failed to parse video metadata, continuing without it:",
				parseError,
			);
		}

		setUploadStatus({ status: "creating" });
		const videoData = await createVideoForServerProcessing({
			duration,
			resolution,
			folderId,
			orgId,
			audio,
			secondAudio: second?.audio,
		});

		const uploadId = videoData.id;

		setUploadStatus({
			status: "uploadingVideo",
			capId: uploadId,
			progress: 0,
			thumbnailUrl: undefined,
		});

		const createProgressTracker = () => {
			const uploadState = {
				videoId: uploadId,
				uploaded: 0,
				total: 0,
				pendingTask: undefined as ReturnType<typeof setTimeout> | undefined,
			};

			const scheduleProgressUpdate = (uploaded: number, total: number) => {
				uploadState.uploaded = uploaded;
				uploadState.total = total;

				if (uploadState.pendingTask) {
					return;
				}

				const shouldSendImmediately = uploaded >= total;

				if (!shouldSendImmediately) {
					uploadState.pendingTask = setTimeout(() => {
						if (uploadState.uploaded < uploadState.total) {
							sendProgressUpdate(
								uploadState.videoId,
								uploadState.uploaded,
								uploadState.total,
							);
						}
						uploadState.pendingTask = undefined;
					}, 2000);
				}
			};

			const cleanup = () => {
				if (uploadState.pendingTask) {
					clearTimeout(uploadState.pendingTask);
					uploadState.pendingTask = undefined;
				}
			};

			const getTotal = () => uploadState.total;
			const didFinishSending = () =>
				uploadState.total > 0 && uploadState.uploaded >= uploadState.total;

			return { scheduleProgressUpdate, cleanup, getTotal, didFinishSending };
		};

		const progressTracker = createProgressTracker();

		// The second file goes first; the bar covers both by size.
		const secondShare =
			second && videoData.secondUpload
				? second.file.size / Math.max(1, second.file.size + file.size)
				: 0;
		if (second && videoData.secondUpload) {
			try {
				await uploadWithTarget({
					target: videoData.secondUpload.uploadTarget,
					body: second.file,
					fileName: second.file.name,
					onProgress: ({ loaded, total }) => {
						setUploadStatus({
							status: "uploadingVideo",
							capId: uploadId,
							progress: (loaded / total) * secondShare * 100,
							thumbnailUrl: undefined,
						});
					},
				});
			} catch (uploadError) {
				await deleteFailedImport(uploadId);
				throw uploadError;
			}
		}

		try {
			await uploadWithTarget({
				target: videoData.uploadTarget,
				body: file,
				fileName: file.name || "pasted-video.mp4",
				onProgress: ({ loaded, total }) => {
					const percent =
						(secondShare + (loaded / total) * (1 - secondShare)) * 100;
					setUploadStatus({
						status: "uploadingVideo",
						capId: uploadId,
						progress: percent,
						thumbnailUrl: undefined,
					});

					progressTracker.scheduleProgressUpdate(loaded, total);
				},
			});
		} catch (uploadError) {
			if (!progressTracker.didFinishSending()) {
				progressTracker.cleanup();
				await deleteFailedImport(uploadId);
				throw uploadError;
			}

			console.warn(
				"Upload request failed after all bytes were sent; verifying object before processing:",
				uploadError,
			);
		}
		progressTracker.cleanup();
		const total = progressTracker.getTotal() || file.size || 1;
		await sendProgressUpdate(uploadId, total, total);

		setUploadStatus({
			status: "serverProcessing",
			capId: uploadId,
		});

		try {
			await triggerVideoProcessing({
				videoId: uploadId,
				rawFileKey: videoData.rawFileKey,
				bucketId: videoData.bucketId,
			});
		} catch (triggerError) {
			console.error("Failed to trigger processing:", triggerError);
			toast.error("Failed to start video processing. Please try again.");
			setUploadStatus(undefined);
			return false;
		}

		setUploadStatus(undefined);
		toast.success(
			"Video uploaded! Processing will continue in the background.",
		);
		return true;
	} catch (err) {
		console.error("Video upload failed", err);

		if (err instanceof Error && err.message === "upgrade_required") {
			toast.error(
				"Video duration exceeds the limit for free accounts. Please upgrade to Pro.",
			);
		} else {
			toast.error("Failed to upload video. Please try again.");
		}
	}

	setUploadStatus(undefined);
	return false;
}
