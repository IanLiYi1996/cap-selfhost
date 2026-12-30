import type { VideoMetadata } from "@cap/database/types";

// Far longer than writing a summary takes.
const GIVEN_UP_MS = 60 * 60 * 1000;

/**
 * The stored status, except that a run which stopped without a word, as when
 * its server was replaced, counts as failed. It would otherwise stay
 * "PROCESSING" for good, with every retry refused.
 */
export function currentAiStatus(
	{ metadata, updatedAt }: { metadata: unknown; updatedAt: Date },
	now = new Date(),
): NonNullable<VideoMetadata["aiGenerationStatus"]> | null {
	const status = (metadata as VideoMetadata | null)?.aiGenerationStatus ?? null;
	const running = status === "QUEUED" || status === "PROCESSING";
	return running && now.getTime() - updatedAt.getTime() > GIVEN_UP_MS
		? "ERROR"
		: status;
}
