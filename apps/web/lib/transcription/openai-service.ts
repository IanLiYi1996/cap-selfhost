import {
	NoSpokenAudioError,
	normalizeServiceResponse,
} from "@/lib/transcription/normalize";
import type { TranscriptionServiceConfig } from "@/lib/transcription/service-config";
import {
	type AddressPolicy,
	parseServiceJson,
	requestTimeoutMs,
	serviceRequest,
	TranscriptionServiceError,
} from "@/lib/transcription/service-http";
import type { TranscriptResult } from "@/lib/transcription/words";

/** Asking again would be billed again and answer the same. */
export function readTranscript(read: () => TranscriptResult): TranscriptResult {
	try {
		return read();
	} catch (error) {
		if (
			error instanceof NoSpokenAudioError ||
			error instanceof TranscriptionServiceError
		) {
			throw error;
		}
		throw new TranscriptionServiceError(
			error instanceof Error ? error.message : String(error),
			{ retryable: false },
		);
	}
}

export async function transcribeWithOpenAIService(params: {
	config: TranscriptionServiceConfig;
	apiKey: string | null;
	audio: Uint8Array;
	durationSeconds: number;
	language: string | null;
	prompt: string;
	timeoutMs?: number;
	classify?: AddressPolicy;
}): Promise<TranscriptResult> {
	const form = new FormData();
	form.append(
		"file",
		new File([new Uint8Array(params.audio)], "audio.mp3", {
			type: "audio/mpeg",
		}),
	);
	form.append("model", params.config.model);
	form.append("response_format", "verbose_json");
	form.append("timestamp_granularities[]", "word");
	form.append("timestamp_granularities[]", "segment");
	const language = params.language?.split("-")[0];
	if (language) form.append("language", language);
	if (params.prompt) form.append("prompt", params.prompt);

	const response = await serviceRequest({
		url: `${params.config.baseUrl}/audio/transcriptions`,
		method: "POST",
		headers: params.apiKey ? { authorization: `Bearer ${params.apiKey}` } : {},
		body: form,
		timeoutMs: params.timeoutMs ?? requestTimeoutMs(params.durationSeconds),
		secret: params.apiKey,
		classify: params.classify,
	});
	return readTranscript(() =>
		normalizeServiceResponse(
			parseServiceJson(response.text),
			params.config.model,
		),
	);
}
