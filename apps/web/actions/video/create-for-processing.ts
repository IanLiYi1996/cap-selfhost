"use server";

import { getCurrentUser } from "@cap/database/auth/session";
import type { Folder, Organisation } from "@cap/web-domain";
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
}): Promise<CreateForProcessingResult> {
	const user = await getCurrentUser();
	if (!user) throw new Error("Unauthorized");
	return createServerProcessingUpload(user, input);
}
