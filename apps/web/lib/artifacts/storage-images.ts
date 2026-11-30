import { fetchStorageUrl } from "@/lib/storage-fetch";
import type { Bucket } from "@/lib/video-materials/storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";
import { type ResolvedImage, toResolvedImage } from "./images";

/** A keyframe or page image from storage, through an internal signed URL. */
export async function loadStoredImage(
	bucket: Bucket,
	key: string,
): Promise<ResolvedImage | null> {
	const url = await bucket
		.getInternalSignedObjectUrl(key)
		.pipe(runWorkflowPromise);
	const response = await fetchStorageUrl(url);
	if (!response.ok) return null;
	return toResolvedImage(new Uint8Array(await response.arrayBuffer()));
}
