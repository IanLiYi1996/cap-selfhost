import type { AssemblyAIEditResult } from "@/lib/edit-transcript";

export type TranscriptWord = {
	text: string;
	start: number;
	end: number;
	confidence: number | null;
	/**
	 * Diarization label ("A", "B", ...). Optional rather than required: absent
	 * whenever diarization is off or its models are missing, and the mapper
	 * normalises it to null so the downstream contract stays `string | null`.
	 */
	speaker?: string | null;
};

export type TranscriptResult = {
	language: string | null;
	model: string;
	durationSeconds: number;
	/** Word times were divided out of segment times. */
	estimatedWordTimes?: boolean;
	words: TranscriptWord[];
};

/**
 * Transcription services report seconds; AssemblyAI — and therefore createEditTranscript —
 * expects milliseconds. Getting this wrong puts the whole timeline three
 * orders of magnitude out, so it lives here behind a unit test.
 */
export function transcriptResultToEditResult(
	result: TranscriptResult,
): AssemblyAIEditResult {
	return {
		language_code: result.language,
		speech_model_used: result.model,
		words: result.words.map((word) => ({
			text: word.text,
			start: Math.round(word.start * 1000),
			end: Math.round(word.end * 1000),
			confidence: word.confidence,
			// `?? null` not just `word.speaker`: the contract is `string | null`, and a
			// word built without the field would otherwise serialise as undefined.
			speaker: word.speaker ?? null,
			channel: null,
		})),
	};
}
