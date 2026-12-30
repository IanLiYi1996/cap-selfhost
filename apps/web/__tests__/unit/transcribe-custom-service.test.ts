import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TranscriptResult } from "@/lib/transcription/words";

const mocks = vi.hoisted(() => ({
	objects: new Map<string, unknown>(),
	updates: [] as Record<string, unknown>[],
	activeService: vi.fn(),
	readServiceKey: vi.fn(),
	awsTranscribe: vi.fn(),
	openai: vi.fn(),
	upload: vi.fn(),
	submit: vi.fn(),
	gatewayState: vi.fn(),
	gatewayResult: vi.fn(),
	sleep: vi.fn(async () => {}),
	fixWords: vi.fn(),
	glossary: vi.fn(),
	timeline: vi.fn(),
	suggest: vi.fn(),
	clearSpeakers: vi.fn(async (_videoId: string) => {}),
	errors: {} as {
		FatalError: new (message: string) => Error;
		RetryableError: new (
			message: string,
			options?: { retryAfter?: number },
		) => Error & { retryAfter?: number };
	},
}));

const schemaMocks = vi.hoisted(() => ({
	videos: {},
	organizations: {},
	videoUploads: {},
	videoEdits: {},
}));

const videoRow = vi.hoisted(() => ({
	id: "video-123",
	ownerId: "user-456",
	orgId: "org-1",
	name: "Weekly",
	duration: 4,
	settings: null,
	source: { type: "webMP4" },
	isScreenshot: false,
	transcriptionStatus: "COMPLETE",
	updatedAt: new Date("2026-12-26T00:00:00.000Z"),
	metadata: {
		editTranscriptBackfill: {
			status: "processing",
			requestId: "request-1",
			requestedAt: "2026-12-26T00:00:00.000Z",
		},
	},
}));

vi.mock("@cap/env", () => ({
	serverEnv: () => ({
		TRANSCRIPTION_BACKEND: "transcribe",
		CAP_AWS_BUCKET: "bucket",
		NEXTAUTH_SECRET: "test-secret-with-enough-entropy",
	}),
}));
vi.mock("@cap/database/schema", () => schemaMocks);
vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: (table: unknown) => {
				if (table === schemaMocks.videoUploads) {
					return { where: () => ({ limit: async () => [] }) };
				}
				if (table === schemaMocks.videoEdits) return { where: async () => [] };
				return {
					leftJoin: () => ({
						where: async () => [{ video: videoRow, orgSettings: null }],
					}),
					where: () =>
						Object.assign(Promise.resolve([videoRow]), {
							limit: async () => [videoRow],
						}),
				};
			},
		}),
		update: () => ({
			set: (values: Record<string, unknown>) => {
				mocks.updates.push(values);
				return { where: async () => [{ affectedRows: 1 }] };
			},
		}),
	}),
}));
vi.mock("drizzle-orm", () => ({
	lt: () => ({}),
	and: () => ({}),
	eq: () => ({}),
	isNull: () => ({}),
	sql: () => ({}),
}));
vi.mock("server-only", () => ({}));
vi.mock("workflow", () => {
	class FatalError extends Error {}
	class RetryableError extends Error {
		retryAfter?: number;
		constructor(message: string, options?: { retryAfter?: number }) {
			super(message);
			this.retryAfter = options?.retryAfter;
		}
	}
	mocks.errors = { FatalError, RetryableError };
	return { FatalError, RetryableError, sleep: mocks.sleep };
});
vi.mock("workflow/api", () => ({ start: vi.fn() }));
vi.mock("@cap/web-backend/src/Storage/index", async () => {
	const { Option } = await import("effect");
	const value = (result: unknown) => ({
		pipe: (runner: (input: unknown) => unknown) => runner(result),
	});
	const bucket = {
		getObject: (key: string) =>
			value(Option.fromNullable(mocks.objects.get(key))),
		putObject: (key: string, body: unknown) => {
			mocks.objects.set(key, body);
			return value(undefined);
		},
		deleteObject: (key: string) => {
			mocks.objects.delete(key);
			return value(undefined);
		},
		listObjects: ({ prefix }: { prefix: string }) =>
			value({
				Contents: [...mocks.objects.keys()]
					.filter((key) => key.startsWith(prefix))
					.map((Key) => ({ Key })),
			}),
		deleteObjects: (list: { Key: string }[]) => {
			for (const { Key } of list) mocks.objects.delete(Key);
			return value(undefined);
		},
		getInternalSignedObjectUrl: () => value("https://storage.test/object"),
	};
	return { Storage: { getAccessForVideo: () => value([bucket]) } };
});
vi.mock("@/lib/workflow-runtime", () => ({
	runWorkflowPromise: (value: unknown) => Promise.resolve(value),
}));
vi.mock("@/lib/video-storage", () => ({
	decodeStorageVideo: (video: unknown) => video,
}));
vi.mock("@/lib/media-client", () => ({
	isMediaServerConfigured: () => true,
	probeVideoViaMediaServer: async () => ({ audioCodec: "aac", duration: 4 }),
	extractAudioViaMediaServer: async () => Buffer.from("audio"),
	checkHasAudioTrackViaMediaServer: async () => true,
}));
vi.mock("@/lib/audio-extract", async () => {
	const { promises: fs } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	return {
		checkHasAudioTrack: async () => true,
		extractAudioFromUrl: vi.fn(),
		cutMp3: vi.fn(),
		mp3StretchesToWav: vi.fn(),
		transcodeForTranscription: async () => {
			const folder = await fs.mkdtemp(join(tmpdir(), "custom-service-"));
			const filePath = join(folder, "audio.mp3");
			await fs.writeFile(filePath, "converted");
			return { filePath, durationSeconds: 4 };
		},
	};
});
vi.mock("@/lib/speakers/queue", () => ({
	queueSpeakerSuggestions: mocks.suggest,
}));
vi.mock("@/lib/video-qa/timeline", () => ({
	ensureVisualTimeline: mocks.timeline,
}));
vi.mock("@/lib/speakers/store", () => ({
	clearSpeakers: mocks.clearSpeakers,
	loadSpeakerNames: async () => ({}),
}));
vi.mock("@/lib/generate-ai", () => ({ startAiGeneration: vi.fn() }));
vi.mock("@/lib/knowledge/queue", () => ({ queueKnowledgeIndex: vi.fn() }));
vi.mock("@/lib/transcribe-vocabulary-store", () => ({
	correctionRules: async () => [],
	organizationGlossary: mocks.glossary,
	readyVocabularies: async () => ({}),
}));
vi.mock("@/lib/transcript-word-fixes", () => ({
	fixMisheardWords: mocks.fixWords,
}));
vi.mock("@/lib/aws-transcribe", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/aws-transcribe")>()),
	runTranscribeJob: mocks.awsTranscribe,
}));
vi.mock("@/lib/transcription/service-store", () => {
	class ServiceChangedError extends Error {}
	return {
		ServiceChangedError,
		activeService: mocks.activeService,
		readServiceKey: mocks.readServiceKey,
	};
});
vi.mock("@/lib/transcription/openai-service", () => ({
	transcribeWithOpenAIService: mocks.openai,
}));
vi.mock("@/lib/transcription/voice-gateway", () => ({
	uploadToVoiceGateway: mocks.upload,
	submitVoiceGatewayTask: mocks.submit,
	voiceGatewayState: mocks.gatewayState,
	fetchVoiceGatewayResult: mocks.gatewayResult,
}));

import { NoSpokenAudioError } from "@/lib/transcription/normalize";
import { TranscriptionServiceError } from "@/lib/transcription/service-http";
import { ServiceChangedError } from "@/lib/transcription/service-store";
import {
	backfillEditTranscriptWorkflow,
	transcribeVideoWorkflow,
} from "@/workflows/transcribe";

const key = "sk-secret-key-1";
const custom = {
	kind: "openai",
	baseUrl: "https://asr.example.com/v1",
	model: "large-v3",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
};
const gateway = {
	...custom,
	kind: "voice-gateway",
	baseUrl: "https://vg.example.com",
	model: "lambda",
};
const said: TranscriptResult = {
	language: "zh",
	model: "m",
	durationSeconds: 4,
	words: [{ text: "你好。", start: 0, end: 1, confidence: null, speaker: "A" }],
};
const folder = "user-456/video-123";
const vtt = () => mocks.objects.get(`${folder}/transcription.vtt`);

const transcribe = () =>
	transcribeVideoWorkflow({
		videoId: "video-123",
		userId: "user-456",
		aiGenerationEnabled: false,
	});
const backfill = () =>
	backfillEditTranscriptWorkflow({
		videoId: "video-123",
		userId: "user-456",
		requestId: "request-1",
	});
const failure = async () => {
	const error = await transcribe().then(
		() => null,
		(reason: unknown) => reason,
	);
	expect(mocks.updates).toContainEqual({ transcriptionStatus: "ERROR" });
	expect(mocks.awsTranscribe).not.toHaveBeenCalled();
	return error as Error & { retryAfter?: number };
};
const taskKey = () =>
	[...mocks.objects.keys()].find((name) =>
		/\/voice-gateway-[0-9a-f]+\.json$/.test(name),
	);

beforeEach(() => {
	vi.clearAllMocks();
	mocks.objects.clear();
	mocks.updates.length = 0;
	mocks.activeService.mockResolvedValue(null);
	mocks.readServiceKey.mockResolvedValue(key);
	mocks.awsTranscribe.mockResolvedValue({ ...said, model: "aws-transcribe" });
	mocks.openai.mockReset().mockResolvedValue(said);
	mocks.upload.mockReset().mockResolvedValue("task-1");
	mocks.submit.mockReset().mockResolvedValue(undefined);
	mocks.gatewayState.mockReset().mockResolvedValue({ state: "done" });
	mocks.gatewayResult.mockReset().mockResolvedValue(said);
	mocks.fixWords.mockImplementation(async (words: unknown) => ({
		words,
		fixes: 0,
	}));
	mocks.glossary.mockResolvedValue(["派单"]);
	mocks.clearSpeakers.mockReset().mockResolvedValue(undefined);
	vi.stubGlobal(
		"fetch",
		vi.fn(async () => new Response(new Uint8Array(8))),
	);
});

describe("choosing the service", () => {
	it("uses the deployment default when the organization has none", async () => {
		await transcribe();
		expect(mocks.activeService).toHaveBeenCalledWith("org-1");
		expect(mocks.awsTranscribe).toHaveBeenCalledTimes(1);
		expect(mocks.openai).not.toHaveBeenCalled();
		expect(mocks.updates.at(-1)).toEqual({ transcriptionStatus: "COMPLETE" });
	});

	it("uses the organization's service instead of the default", async () => {
		mocks.activeService.mockResolvedValue(custom);
		await transcribe();
		expect(mocks.awsTranscribe).not.toHaveBeenCalled();
		expect(mocks.openai).toHaveBeenCalledTimes(1);
		expect(mocks.openai.mock.calls[0]?.[0]).toMatchObject({
			config: custom,
			apiKey: key,
			language: null,
			prompt: "派单",
			durationSeconds: 4,
		});
		expect(vtt()).toContain("你好。");
		expect(mocks.fixWords).toHaveBeenCalledTimes(1);
	});

	it("does not send the vocabulary when that is off", async () => {
		mocks.activeService.mockResolvedValue({ ...custom, sendVocabulary: false });
		await transcribe();
		expect(mocks.openai.mock.calls[0]?.[0].prompt).toBe("");
	});

	it("also fills in edit transcripts, without word fixes", async () => {
		mocks.activeService.mockResolvedValue(custom);
		expect(await backfill()).toEqual({ success: true });
		expect(mocks.openai).toHaveBeenCalledTimes(1);
		expect(mocks.openai.mock.calls[0]?.[0].language).toBeNull();
		expect(mocks.fixWords).not.toHaveBeenCalled();
		expect(mocks.awsTranscribe).not.toHaveBeenCalled();
		expect(
			[...mocks.objects.keys()].some((name) =>
				name.startsWith(`${folder}/transcription-edit-transcript/custom-`),
			),
		).toBe(true);
	});
});

describe("suggesting who speaks", () => {
	const withAi = () =>
		transcribeVideoWorkflow({
			videoId: "video-123",
			userId: "user-456",
			aiGenerationEnabled: true,
		});

	it("is left to the screen timeline when one was started", async () => {
		mocks.timeline.mockResolvedValue("started");
		await withAi();
		expect(mocks.timeline).toHaveBeenCalledWith(expect.anything(), {
			suggestSpeakers: true,
		});
		expect(mocks.suggest).not.toHaveBeenCalled();
	});

	it.each(["ready", "unavailable", "pending"])(
		"starts at once when the timeline is %s",
		async (state) => {
			mocks.timeline.mockResolvedValue(state);
			await withAi();
			expect(mocks.suggest).toHaveBeenCalledWith("video-123");
		},
	);

	it("still starts when the timeline could not be", async () => {
		mocks.timeline.mockRejectedValue(new Error("down"));
		await withAi();
		expect(mocks.suggest).toHaveBeenCalledWith("video-123");
	});

	it("does not happen without AI features", async () => {
		await transcribe();
		expect(mocks.suggest).not.toHaveBeenCalled();
	});
});

describe("a new transcription", () => {
	it("clears the names of the old labels before it is stored", async () => {
		mocks.objects.set(`${folder}/transcription.en.vtt`, "old");
		mocks.clearSpeakers.mockImplementation(async () => {
			expect(vtt()).toBeUndefined();
		});
		await transcribe();
		expect(mocks.clearSpeakers).toHaveBeenCalledWith("video-123");
		expect(vtt()).toContain("Speaker A: 你好。");
		expect(mocks.objects.has(`${folder}/transcription.en.vtt`)).toBe(false);
	});

	it("is not stored when old names could not be cleared", async () => {
		mocks.clearSpeakers.mockRejectedValue(new Error("database"));
		await failure().catch(() => {});
		expect(vtt()).toBeUndefined();
	});
});

describe("a failing custom service", () => {
	beforeEach(() => mocks.activeService.mockResolvedValue(custom));

	it("is retried when that can help, after the time it asked for", async () => {
		mocks.openai.mockRejectedValue(
			new TranscriptionServiceError("busy", {
				retryable: true,
				status: 429,
				retryAfterMs: 7000,
			}),
		);
		const error = await failure();
		expect(error).toBeInstanceOf(mocks.errors.RetryableError);
		expect(error.retryAfter).toBe(7000);
	});

	it("is not retried when that cannot help", async () => {
		mocks.openai.mockRejectedValue(
			new TranscriptionServiceError("bad key", {
				retryable: false,
				status: 401,
			}),
		);
		expect(await failure()).toBeInstanceOf(mocks.errors.FatalError);
	});

	it("stops when the service was changed meanwhile", async () => {
		mocks.readServiceKey.mockRejectedValue(new ServiceChangedError());
		expect(await failure()).toBeInstanceOf(mocks.errors.FatalError);
		expect(mocks.openai).not.toHaveBeenCalled();
	});

	it("marks silence as no audio", async () => {
		mocks.openai.mockRejectedValue(new NoSpokenAudioError());
		expect((await transcribe()).success).toBe(true);
		expect(mocks.updates).toContainEqual({ transcriptionStatus: "NO_AUDIO" });
	});
});

describe("Voice Gateway", () => {
	beforeEach(() => mocks.activeService.mockResolvedValue(gateway));

	it("uploads, submits, waits and reads the result", async () => {
		mocks.gatewayState
			.mockResolvedValueOnce({ state: "running" })
			.mockResolvedValueOnce({ state: "done" });
		await transcribe();
		expect(mocks.upload).toHaveBeenCalledTimes(1);
		expect(mocks.submit).toHaveBeenCalledWith(
			expect.objectContaining({ baseUrl: gateway.baseUrl, apiKey: key }),
			"task-1",
			{ mode: "lambda", language: null, hotwords: "派单" },
		);
		expect(mocks.sleep).toHaveBeenCalledTimes(2);
		expect(mocks.sleep).toHaveBeenCalledWith("15s");
		expect(vtt()).toContain("你好。");
		expect(mocks.awsTranscribe).not.toHaveBeenCalled();
	});

	it("covers edit transcripts too", async () => {
		expect(await backfill()).toEqual({ success: true });
		expect(mocks.upload).toHaveBeenCalledTimes(1);
		expect(mocks.fixWords).not.toHaveBeenCalled();
	});

	it("reuses a stored result without asking again", async () => {
		await transcribe();
		await transcribe();
		expect(mocks.upload).toHaveBeenCalledTimes(1);
		expect(mocks.gatewayResult).toHaveBeenCalledTimes(1);
	});

	const interruptAfterUpload = async () => {
		mocks.submit.mockRejectedValueOnce(
			new TranscriptionServiceError("lost", { retryable: true }),
		);
		await failure();
		expect(mocks.objects.get(taskKey() ?? "")).toBe('{"taskId":"task-1"}');
		mocks.upload.mockClear();
		mocks.submit.mockClear();
	};

	it.each([
		["running", 0, 0],
		["done", 0, 0],
		["init", 0, 1],
		["missing", 1, 1],
		["failed", 1, 1],
	])("resumes a task that is %s", async (state, uploads, submissions) => {
		await interruptAfterUpload();
		mocks.gatewayState.mockResolvedValueOnce({ state, reason: "x" });
		await transcribe();
		expect(mocks.upload).toHaveBeenCalledTimes(uploads);
		expect(mocks.submit).toHaveBeenCalledTimes(submissions);
	});

	it("waits out an error that the gateway recovers from", async () => {
		for (let i = 0; i < 59; i++) {
			mocks.gatewayState.mockResolvedValueOnce({
				state: "failed",
				reason: "timeout",
			});
		}
		await transcribe();
		expect(mocks.updates.at(-1)).toEqual({ transcriptionStatus: "COMPLETE" });
	});

	it("fails after 15 minutes of error, with the reason", async () => {
		mocks.gatewayState.mockResolvedValue({
			state: "failed",
			reason: "GPU 没开",
		});
		const error = await failure();
		expect(error).toBeInstanceOf(mocks.errors.FatalError);
		expect(error.message).toContain("GPU 没开");
		expect(mocks.sleep).toHaveBeenCalledTimes(60);
	});

	it("gives up after 4 hours", async () => {
		mocks.gatewayState.mockResolvedValue({ state: "running" });
		expect(await failure()).toBeInstanceOf(mocks.errors.FatalError);
		expect(mocks.sleep).toHaveBeenCalledTimes(960);
	});

	it("stops when the task disappears", async () => {
		mocks.gatewayState.mockResolvedValue({ state: "missing" });
		expect(await failure()).toBeInstanceOf(mocks.errors.FatalError);
		expect(mocks.sleep).toHaveBeenCalledTimes(1);
	});
});

describe("long transcriptions", () => {
	const claims = () =>
		mocks.updates.filter((values) => values.updatedAt instanceof Date).length;

	it("stay claimed while the service works, so they are not started twice", async () => {
		mocks.activeService.mockResolvedValue(custom);
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			let during = 0;
			mocks.openai.mockImplementation(async () => {
				const before = claims();
				await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000);
				during = claims() - before;
				return said;
			});
			await transcribe();
			expect(during).toBeGreaterThanOrEqual(4);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stay claimed while Voice Gateway works", async () => {
		mocks.activeService.mockResolvedValue(gateway);
		mocks.gatewayState
			.mockResolvedValueOnce({ state: "running" })
			.mockResolvedValueOnce({ state: "running" });
		await transcribe();
		expect(claims()).toBeGreaterThanOrEqual(3);
	});

	it("do not touch the video for an edit transcript, which that would discard", async () => {
		for (const service of [custom, gateway]) {
			mocks.activeService.mockResolvedValue(service);
			await backfill();
		}
		expect(claims()).toBe(0);
	});

	it("wait at most half an hour before a retry", async () => {
		mocks.activeService.mockResolvedValue(custom);
		mocks.openai.mockRejectedValue(
			new TranscriptionServiceError("busy", {
				retryable: true,
				status: 429,
				retryAfterMs: 5 * 60 * 60 * 1000,
			}),
		);
		expect((await failure()).retryAfter).toBe(30 * 60 * 1000);
	});
});

describe("stored results", () => {
	it.each([
		["custom service", custom],
		["Voice Gateway", gateway],
	])("of a %s are not used for a replaced recording", async (_, service) => {
		mocks.activeService.mockResolvedValue(service);
		const calls = () =>
			mocks.openai.mock.calls.length + mocks.upload.mock.calls.length;
		await transcribe();
		await transcribe();
		expect(calls()).toBe(1);
		const { source } = videoRow;
		Object.assign(videoRow, {
			source: { type: "desktopMP4", outputKey: "new.mp4" },
		});
		try {
			await transcribe();
		} finally {
			Object.assign(videoRow, { source });
		}
		expect(calls()).toBe(2);
	});

	it.each([
		["custom service", custom],
		["Voice Gateway", gateway],
	])(
		"of a %s break captions between words, also when reused",
		async (_, service) => {
			mocks.activeService.mockResolvedValue(service);
			const characters = {
				...said,
				words: [..."我们今天发布新版本计划"].map((text, i) => ({
					text,
					start: i * 0.2,
					end: (i + 1) * 0.2,
					confidence: null,
				})),
			};
			mocks.openai.mockResolvedValue(characters);
			mocks.gatewayResult.mockResolvedValue(characters);
			await transcribe();
			await transcribe();
			expect(
				mocks.openai.mock.calls.length + mocks.gatewayResult.mock.calls.length,
			).toBe(1);
			expect(vtt()).toContain("我们今天发布新版本计划");
		},
	);

	it("without a usable word are an error, not empty captions", async () => {
		mocks.activeService.mockResolvedValue(custom);
		mocks.openai.mockResolvedValue({
			...said,
			words: [{ text: "late", start: 90, end: 91, confidence: null }],
		});
		expect(await failure()).toBeInstanceOf(mocks.errors.FatalError);
		expect(vtt()).toBeUndefined();
	});
});

describe("the key", () => {
	it("is not stored or logged", async () => {
		const logged: unknown[] = [];
		for (const method of ["log", "warn", "error"] as const) {
			vi.spyOn(console, method).mockImplementation((...args) => {
				logged.push(...args);
			});
		}
		for (const service of [custom, gateway]) {
			mocks.activeService.mockResolvedValue(service);
			await transcribe();
		}
		vi.restoreAllMocks();
		expect(JSON.stringify([...mocks.objects])).not.toContain(key);
		expect(JSON.stringify(logged)).not.toContain(key);
	});
});
