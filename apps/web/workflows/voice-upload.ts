import { finishVoiceUpload } from "@/lib/speakers/voice-store";
import { computeUploadedVoice } from "@/lib/speakers/voice-task";

/** Turns an uploaded recording into somebody's voice, and deletes it. */
export async function voiceUploadWorkflow({ uploadId }: { uploadId: string }) {
	"use workflow";

	return { outcome: await readUpload(uploadId) };
}

// One step from computing to storing: what a step returns is recorded, and a
// voice must not be.
async function readUpload(uploadId: string): Promise<string> {
	"use step";

	try {
		const result = await computeUploadedVoice(uploadId);
		await finishVoiceUpload(uploadId, result);
		return "reason" in result ? result.reason : "ready";
	} catch (error) {
		console.error(
			`[speakers] upload ${uploadId}: reading failed`,
			error instanceof Error ? error.name : "",
		);
		await finishVoiceUpload(uploadId, { reason: "error" });
		return "error";
	}
}
