"use server";

import { getCurrentUser } from "@cap/database/auth/session";
import type { Folder, Organisation } from "@cap/web-domain";
import {
	AUDIO_UPLOAD_EXTENSIONS,
	type AudioUploadExtension,
} from "@/lib/audio-upload-types";
import {
	type CreateForProcessingResult,
	createServerProcessingUpload,
} from "@/lib/server-processing-upload";

export type { CreateForProcessingResult };

export async function createVideoForServerProcessing(input: {
	duration?: number;
	resolution?: string;
	folderId?: Folder.FolderId;
	orgId: Organisation.OrganisationId;
	audio?: AudioUploadExtension;
	secondAudio?: AudioUploadExtension;
}): Promise<CreateForProcessingResult> {
	const user = await getCurrentUser();
	if (!user) throw new Error("Unauthorized");
	// Server actions take anything the caller sends.
	if (
		[input.audio, input.secondAudio].some(
			(audio) =>
				audio !== undefined && !AUDIO_UPLOAD_EXTENSIONS.includes(audio),
		)
	) {
		throw new Error("Unsupported audio file");
	}
	return createServerProcessingUpload(user, input);
}
