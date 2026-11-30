"use server";

import { getCurrentUser } from "@cap/database/auth/session";
import type { Video } from "@cap/web-domain";
import { startServerProcessing } from "@/lib/server-processing-upload";

export async function triggerVideoProcessing(input: {
	videoId: Video.VideoId;
	rawFileKey: string;
	bucketId: string | null;
}): Promise<{ success: boolean }> {
	const user = await getCurrentUser();
	if (!user) throw new Error("Unauthorized");
	return startServerProcessing(user, input);
}
