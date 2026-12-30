import { createHash } from "node:crypto";
import type { TranscriptionServiceConfig } from "@/lib/transcription/service-config";

const FORMAT_VERSION = 1;

/** Names stored results, so a changed service or recording gets new ones. */
export function configFingerprint(
	config: TranscriptionServiceConfig,
	language: string,
	source: string,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				FORMAT_VERSION,
				config.kind,
				config.baseUrl,
				config.model,
				config.maxUploadMb,
				config.maxChunkMinutes,
				config.sendVocabulary,
				language,
				source,
			]),
		)
		.digest("hex")
		.slice(0, 16);
}
