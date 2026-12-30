export type TranscriptionServiceKind = "openai" | "voice-gateway";

export type TranscriptionServiceConfig = {
	kind: TranscriptionServiceKind;
	baseUrl: string;
	/** For Voice Gateway, the recognition mode. */
	model: string;
	maxUploadMb: number;
	maxChunkMinutes: number | null;
	sendVocabulary: boolean;
};

export const VOICE_GATEWAY_MODES = ["lambda", "gpu"] as const;
export type VoiceGatewayMode = (typeof VOICE_GATEWAY_MODES)[number];

export const DEFAULT_MAX_UPLOAD_MB = 25;
export const MIN_CHUNK_MINUTES = 3;
const MIN_UPLOAD_MB = 2;
const MAX_UPLOAD_MB = 2000;
const MAX_CHUNK_MINUTES = 24 * 60;
const MAX_MODEL_LENGTH = 255;
const MAX_URL_LENGTH = 1024;

function parseBaseUrl(input: unknown): string | null {
	if (typeof input !== "string") return null;
	const text = input.trim();
	if (text.length > MAX_URL_LENGTH || /[?#]/.test(text)) return null;
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (url.username || url.password || !url.hostname) return null;
	return url.href.replace(/\/+$/, "");
}

const wholeNumber = (value: unknown, min: number, max: number) =>
	typeof value === "number" &&
	Number.isInteger(value) &&
	value >= min &&
	value <= max;

export function parseServiceConfig(
	input: unknown,
):
	| { ok: true; config: TranscriptionServiceConfig }
	| { ok: false; error: string } {
	const fail = (error: string) => ({ ok: false as const, error });
	if (typeof input !== "object" || input === null) {
		return fail("Enter the service settings");
	}
	const record = input as Record<string, unknown>;
	const { kind, maxUploadMb, maxChunkMinutes, sendVocabulary } = record;
	if (kind !== "openai" && kind !== "voice-gateway") {
		return fail("Choose a transcription service");
	}
	const baseUrl = parseBaseUrl(record.baseUrl);
	if (!baseUrl) {
		return fail(
			"Enter a full address, such as https://asr.example.com/v1, without a username or query",
		);
	}
	const model = typeof record.model === "string" ? record.model.trim() : "";
	if (kind === "voice-gateway") {
		if (!VOICE_GATEWAY_MODES.some((mode) => mode === model)) {
			return fail("Choose Lambda or GPU recognition");
		}
	} else if (!model || model.length > MAX_MODEL_LENGTH) {
		return fail("Enter the model name");
	}
	if (!wholeNumber(maxUploadMb, MIN_UPLOAD_MB, MAX_UPLOAD_MB)) {
		return fail(
			`Max upload must be a whole number from ${MIN_UPLOAD_MB} to ${MAX_UPLOAD_MB} MB`,
		);
	}
	if (
		maxChunkMinutes !== null &&
		!wholeNumber(maxChunkMinutes, MIN_CHUNK_MINUTES, MAX_CHUNK_MINUTES)
	) {
		return fail(
			`Max length must be at least ${MIN_CHUNK_MINUTES} minutes, or empty for no limit`,
		);
	}
	if (typeof sendVocabulary !== "boolean") {
		return fail("Choose whether to send the vocabulary");
	}
	return {
		ok: true,
		config: {
			kind,
			baseUrl,
			model,
			maxUploadMb: maxUploadMb as number,
			maxChunkMinutes: maxChunkMinutes as number | null,
			sendVocabulary,
		},
	};
}

export type KeyChange =
	| { action: "keep" }
	| { action: "remove" }
	| { action: "replace"; key: string };

export function parseKeyChange(input: unknown): KeyChange | null {
	if (typeof input !== "object" || input === null) return null;
	const { action, key } = input as Record<string, unknown>;
	if (action === "keep" || action === "remove") return { action };
	return action === "replace" && typeof key === "string"
		? { action, key }
		: null;
}

export function sameOrigin(a: string, b: string): boolean {
	try {
		return new URL(a).origin === new URL(b).origin;
	} catch {
		return false;
	}
}

const estimatedTokens = (text: string) => {
	const han = text.match(/\p{Script=Han}/gu)?.length ?? 0;
	return han * 1.5 + Math.ceil(([...text].length - han) / 3);
};

const PROMPT_SEPARATOR = "、";
const DEFAULT_PROMPT_TOKENS = 200;

export function vocabularyPrompt(
	terms: string[],
	maxTokens = DEFAULT_PROMPT_TOKENS,
): string {
	const kept: string[] = [];
	let used = 0;
	for (const term of terms) {
		const cost =
			estimatedTokens(term) +
			(kept.length > 0 ? estimatedTokens(PROMPT_SEPARATOR) : 0);
		if (used + cost > maxTokens) continue;
		kept.push(term);
		used += cost;
	}
	return kept.join(PROMPT_SEPARATOR);
}

export const keyHint = (key: string): string | null =>
	key.length >= 12 ? key.slice(-4) : null;
