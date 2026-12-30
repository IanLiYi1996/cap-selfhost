import { serverEnv } from "@cap/env";

/** Whether this deployment can transcribe without an organization's service. */
export function isTranscriptionConfigured(): boolean {
	return (
		serverEnv().TRANSCRIPTION_BACKEND === "transcribe" ||
		Boolean(serverEnv().ASSEMBLY_API_KEY)
	);
}
