import { NoSpokenAudioError } from "@/lib/transcription/normalize";
import { transcribeWithOpenAIService } from "@/lib/transcription/openai-service";
import type {
	TranscriptionServiceConfig,
	VoiceGatewayMode,
} from "@/lib/transcription/service-config";
import {
	type AddressPolicy,
	TranscriptionServiceError,
} from "@/lib/transcription/service-http";
import type { ServiceTestResult } from "@/lib/transcription/service-store";
import { TEST_AUDIO_SECONDS, testAudio } from "@/lib/transcription/test-audio";
import {
	fetchVoiceGatewayResult,
	submitVoiceGatewayTask,
	uploadToVoiceGateway,
	voiceGatewayState,
} from "@/lib/transcription/voice-gateway";
import type {
	TranscriptResult,
	TranscriptWord,
} from "@/lib/transcription/words";

// CloudFront gives up on a response after 60 seconds.
const TEST_TIMEOUT_MS = 50_000;
const POLL_MS = 2_000;
const TEST_VOCABULARY = "Agent";
const MAX_TEXT_LENGTH = 500;

type TestOptions = {
	timeoutMs?: number;
	pollMs?: number;
	classify?: AddressPolicy;
};

const failed = (message: string) =>
	new TranscriptionServiceError(message, { retryable: false });

async function runVoiceGateway(
	config: TranscriptionServiceConfig,
	apiKey: string | null,
	expired: AbortSignal,
	options: TestOptions,
): Promise<TranscriptResult> {
	const access = {
		baseUrl: config.baseUrl,
		apiKey,
		classify: options.classify,
	};
	const taskId = await uploadToVoiceGateway(access, testAudio());
	await submitVoiceGatewayTask(access, taskId, {
		mode: config.model as VoiceGatewayMode,
		language: null,
		hotwords: config.sendVocabulary ? TEST_VOCABULARY : "",
	});
	while (!expired.aborted) {
		const current = await voiceGatewayState(access, taskId);
		if (current.state === "done") {
			return fetchVoiceGatewayResult(access, taskId);
		}
		if (current.state === "failed") throw failed(current.reason);
		if (current.state === "missing") {
			throw failed("Voice Gateway lost the test recording");
		}
		await new Promise((resolve) =>
			setTimeout(resolve, options.pollMs ?? POLL_MS),
		);
	}
	throw failed("The test timed out");
}

function joinWords(words: TranscriptWord[]): string {
	let text = "";
	for (const word of words) {
		const wide =
			/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。！？、：；]/u;
		const together =
			!text || wide.test(text.at(-1) ?? "") || wide.test(word.text[0] ?? "");
		text += together ? word.text : ` ${word.text}`;
	}
	return text.slice(0, MAX_TEXT_LENGTH);
}

/** Sends the bundled recording through the code real recordings use. */
export async function testService(
	config: TranscriptionServiceConfig,
	apiKey: string | null,
	options: TestOptions = {},
): Promise<ServiceTestResult> {
	const timeoutMs = options.timeoutMs ?? TEST_TIMEOUT_MS;
	const started = Date.now();
	const base = () => ({
		testedAt: new Date(started).toISOString(),
		seconds: Math.round((Date.now() - started) / 100) / 10,
	});
	const expired = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		const run =
			config.kind === "voice-gateway"
				? runVoiceGateway(config, apiKey, expired.signal, options)
				: transcribeWithOpenAIService({
						config,
						apiKey,
						audio: testAudio(),
						durationSeconds: TEST_AUDIO_SECONDS,
						language: null,
						prompt: config.sendVocabulary ? TEST_VOCABULARY : "",
						timeoutMs,
						classify: options.classify,
					});
		const result = await Promise.race([
			run,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => {
					expired.abort();
					reject(
						failed(
							`The test did not finish in ${timeoutMs / 1000} seconds. If the service was idle, try again.`,
						),
					);
				}, timeoutMs);
			}),
		]);
		return {
			...base(),
			passed: true,
			wordTimes: !result.estimatedWordTimes,
			speakers: result.words.some((word) => word.speaker),
			punctuation: result.words.some((word) => /\p{P}/u.test(word.text)),
			text: joinWords(result.words),
			error: null,
		};
	} catch (error) {
		let message = "The test failed";
		if (error instanceof NoSpokenAudioError) {
			message = "The service heard no speech in the test recording";
		} else if (error instanceof TranscriptionServiceError) {
			message = error.message;
		} else {
			console.error("[transcription-service] Test failed", error);
		}
		return {
			...base(),
			passed: false,
			wordTimes: false,
			speakers: false,
			punctuation: false,
			text: "",
			error: message,
		};
	} finally {
		clearTimeout(timer);
	}
}
