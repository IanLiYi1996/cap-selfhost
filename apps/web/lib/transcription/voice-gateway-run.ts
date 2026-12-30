import type { ResultStore } from "@/lib/transcription/custom-run";
import {
	fetchVoiceGatewayResult,
	submitVoiceGatewayTask,
	uploadToVoiceGateway,
	type VoiceGatewayAccess,
	type VoiceGatewayState,
	voiceGatewayState,
} from "@/lib/transcription/voice-gateway";
import type { TranscriptResult } from "@/lib/transcription/words";

type Run = { store: ResultStore; fingerprint: string };

const taskName = (fingerprint: string) => `voice-gateway-${fingerprint}.json`;
const resultName = (fingerprint: string) =>
	`voice-gateway-${fingerprint}-result.json`;

async function readTask({ store, fingerprint }: Run): Promise<string | null> {
	const stored = await store.read(taskName(fingerprint));
	return stored ? (JSON.parse(stored) as { taskId: string }).taskId : null;
}

/**
 * Hands the recording over once: the task is stored before it is submitted,
 * so a retry continues it instead of uploading again.
 */
export async function startVoiceGatewayRun(
	params: Run & {
		access: () => Promise<VoiceGatewayAccess>;
		audio: () => Promise<Uint8Array>;
		options: Parameters<typeof submitVoiceGatewayTask>[2];
	},
): Promise<void> {
	if (await params.store.read(resultName(params.fingerprint))) return;
	const access = await params.access();
	let taskId = await readTask(params);
	const { state } = taskId
		? await voiceGatewayState(access, taskId)
		: { state: "missing" };
	if (state === "running" || state === "done") return;
	if (!taskId || state !== "init") {
		taskId = await uploadToVoiceGateway(access, await params.audio());
		await params.store.write(
			taskName(params.fingerprint),
			JSON.stringify({ taskId }),
		);
	}
	await submitVoiceGatewayTask(access, taskId, params.options);
}

export async function checkVoiceGatewayRun(
	params: Run & { access: () => Promise<VoiceGatewayAccess> },
): Promise<VoiceGatewayState> {
	if (await params.store.read(resultName(params.fingerprint))) {
		return { state: "done" };
	}
	const taskId = await readTask(params);
	return taskId
		? voiceGatewayState(await params.access(), taskId)
		: { state: "missing" };
}

export async function finishVoiceGatewayRun(
	params: Run & { access: () => Promise<VoiceGatewayAccess> },
): Promise<TranscriptResult> {
	const stored = await params.store.read(resultName(params.fingerprint));
	if (stored) return JSON.parse(stored) as TranscriptResult;
	const taskId = await readTask(params);
	if (!taskId) throw new Error("The Voice Gateway task was not stored");
	const result = await fetchVoiceGatewayResult(await params.access(), taskId);
	await params.store.write(
		resultName(params.fingerprint),
		JSON.stringify(result),
	);
	return result;
}
