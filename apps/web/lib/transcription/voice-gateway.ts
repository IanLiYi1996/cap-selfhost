import { normalizeVoiceGatewayTranscript } from "@/lib/transcription/normalize";
import { readTranscript } from "@/lib/transcription/openai-service";
import type { VoiceGatewayMode } from "@/lib/transcription/service-config";
import {
	type AddressPolicy,
	parseServiceJson,
	serviceRequest,
	TranscriptionServiceError,
	withoutSecret,
} from "@/lib/transcription/service-http";
import type { TranscriptResult } from "@/lib/transcription/words";

const SINGLE_UPLOAD_BYTES = 25 * 1024 * 1024;
const PART_BYTES = 8 * 1024 * 1024;
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 60 * 1000;
const FILE_NAME = "recording.mp3";
const FILE_TYPE = "audio/mpeg";
const MAX_REASON_LENGTH = 300;

export type VoiceGatewayAccess = {
	baseUrl: string;
	apiKey: string | null;
	classify?: AddressPolicy;
};

async function gatewayJson(
	access: VoiceGatewayAccess,
	method: "GET" | "POST",
	path: string,
	body?: FormData | Record<string, unknown>,
): Promise<Record<string, unknown>> {
	const isForm = body instanceof FormData;
	const response = await serviceRequest({
		url: `${access.baseUrl}/api/audio${path}`,
		method,
		headers: {
			...(access.apiKey ? { "x-mcp-api-key": access.apiKey } : {}),
			...(body && !isForm ? { "content-type": "application/json" } : {}),
		},
		body: isForm ? body : body && JSON.stringify(body),
		timeoutMs: isForm ? UPLOAD_TIMEOUT_MS : REQUEST_TIMEOUT_MS,
		secret: access.apiKey,
		classify: access.classify,
	});
	const value = parseServiceJson(response.text);
	return typeof value === "object" && value !== null
		? (value as Record<string, unknown>)
		: {};
}

function text(record: Record<string, unknown>, name: string): string {
	const value = record[name];
	if (typeof value === "string" && value) return value;
	throw new TranscriptionServiceError(`Voice Gateway's answer has no ${name}`, {
		retryable: false,
	});
}

const taskPath = (taskId: string) => `/${encodeURIComponent(taskId)}`;

/** Returns the task the recording was stored under. */
export async function uploadToVoiceGateway(
	access: VoiceGatewayAccess,
	audio: Uint8Array,
): Promise<string> {
	if (audio.length <= SINGLE_UPLOAD_BYTES) {
		const form = new FormData();
		form.append(
			"file",
			new File([new Uint8Array(audio)], FILE_NAME, { type: FILE_TYPE }),
		);
		return text(await gatewayJson(access, "POST", "/upload", form), "id");
	}

	const upload = await gatewayJson(access, "POST", "/uploads", {
		filename: FILE_NAME,
		content_type: FILE_TYPE,
	});
	const taskId = text(upload, "id");
	const uploadId = text(upload, "upload_id");
	const uploadPath = `/uploads${taskPath(taskId)}`;
	for (let part = 1; (part - 1) * PART_BYTES < audio.length; part++) {
		const signed = await gatewayJson(
			access,
			"POST",
			`${uploadPath}/parts/${part}`,
			{ upload_id: uploadId, filename: FILE_NAME },
		);
		await serviceRequest({
			url: text(signed, "url"),
			method: "PUT",
			body: audio.subarray((part - 1) * PART_BYTES, part * PART_BYTES),
			timeoutMs: UPLOAD_TIMEOUT_MS,
			classify: access.classify,
		});
	}
	await gatewayJson(access, "POST", `${uploadPath}/complete`, {
		upload_id: uploadId,
		filename: FILE_NAME,
		size: audio.length,
	});
	return taskId;
}

export async function submitVoiceGatewayTask(
	access: VoiceGatewayAccess,
	taskId: string,
	options: {
		mode: VoiceGatewayMode;
		language: string | null;
		hotwords: string;
	},
): Promise<void> {
	await gatewayJson(access, "POST", `${taskPath(taskId)}/analyze_async`, {
		diarization: true,
		with_llm: false,
		asr_mode: options.mode,
		...(options.language ? { language: options.language } : {}),
		...(options.hotwords ? { hotwords: options.hotwords } : {}),
	});
}

export type VoiceGatewayState =
	| { state: "init" | "running" | "done" | "missing" }
	| { state: "failed"; reason: string };

export async function voiceGatewayState(
	access: VoiceGatewayAccess,
	taskId: string,
): Promise<VoiceGatewayState> {
	let status: unknown;
	try {
		({ status } = await gatewayJson(
			access,
			"GET",
			`${taskPath(taskId)}/progress`,
		));
	} catch (error) {
		if (error instanceof TranscriptionServiceError && error.status === 404) {
			return { state: "missing" };
		}
		throw error;
	}
	switch (status) {
		case "init":
		case "done":
			return { state: status };
		case "queued":
		case "processing":
			return { state: "running" };
		case "cancelled":
			return { state: "failed", reason: "The task was cancelled" };
		case "error": {
			const { errorMessage } = await gatewayJson(
				access,
				"GET",
				taskPath(taskId),
			);
			return {
				state: "failed",
				reason:
					typeof errorMessage === "string" && errorMessage
						? withoutSecret(errorMessage, access.apiKey).slice(
								0,
								MAX_REASON_LENGTH,
							)
						: "No reason given",
			};
		}
		default:
			throw new TranscriptionServiceError(
				"Voice Gateway returned an unknown status",
				{ retryable: false },
			);
	}
}

export async function fetchVoiceGatewayResult(
	access: VoiceGatewayAccess,
	taskId: string,
): Promise<TranscriptResult> {
	const details = await gatewayJson(access, "GET", taskPath(taskId));
	return readTranscript(() => normalizeVoiceGatewayTranscript(details));
}
