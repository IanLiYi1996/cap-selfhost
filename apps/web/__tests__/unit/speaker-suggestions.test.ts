import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	objects: new Map<string, string>(),
	video: {} as Record<string, unknown>,
	edits: [] as unknown[],
	generate: vi.fn(),
	claim: vi.fn(),
	finish: vi.fn(),
	start: vi.fn(),
	timeline: vi.fn(),
	materials: vi.fn(),
	aiConfigured: true,
	voicesAvailable: true,
	hasVoices: vi.fn(),
	loadVoices: vi.fn(),
	compute: vi.fn(),
}));

vi.mock("@cap/database", async () => {
	const { videoEdits } = await import("@cap/database/schema");
	return {
		db: () => ({
			select: () => ({
				from: (table: unknown) => ({
					where: () => {
						const rows = table === videoEdits ? mocks.edits : [mocks.video];
						return Object.assign(Promise.resolve(rows), {
							limit: async () => rows,
						});
					},
				}),
			}),
		}),
	};
});
vi.mock("@cap/web-backend/src/Storage/index", () => ({
	Storage: {
		getAccessForVideo: () =>
			Effect.succeed([
				{
					getObject: (key: string) =>
						Effect.succeed(Option.fromNullable(mocks.objects.get(key))),
					getInternalSignedObjectUrl: (key: string) =>
						Effect.succeed(`https://storage.test/${key}`),
				},
			]),
	},
}));
vi.mock("@/lib/workflow-runtime", () => ({
	runWorkflowPromise: Effect.runPromise,
}));
vi.mock("@/lib/video-storage", () => ({
	decodeStorageVideo: (video: unknown) => video,
}));
vi.mock("@/lib/storage-fetch", () => ({
	fetchStorageUrl: async () => new Response(new Uint8Array(4)),
}));
vi.mock("@/lib/ai/provider", () => ({
	isAiConfigured: () => mocks.aiConfigured,
}));
vi.mock("@/lib/ai/run", () => ({
	runWithAiProviders: (
		_: string,
		run: (selection: { model: () => object }) => unknown,
	) => run({ model: () => ({}) }),
}));
vi.mock("ai", () => ({ generateText: mocks.generate }));
vi.mock("@/lib/video-materials/materials", () => ({
	loadMaterials: mocks.materials,
}));
vi.mock("@/lib/speakers/store", () => ({
	claimSuggestions: mocks.claim,
	finishSuggestions: mocks.finish,
}));
vi.mock("@/lib/speakers/voice-store", () => ({
	hasVoices: mocks.hasVoices,
	loadVoices: mocks.loadVoices,
}));
vi.mock("@/lib/speakers/voice-task", () => ({
	voicesAvailable: () => mocks.voicesAvailable,
	computeVoices: mocks.compute,
}));
vi.mock("workflow/api", () => ({ start: mocks.start }));

import { queueSpeakerSuggestions } from "@/lib/speakers/queue";
import { speakerSuggestionsWorkflow } from "@/workflows/speaker-suggestions";

const folder = "me/v1";
const cue = (i: number, from: number, to: number, text: string) =>
	`${i}\n00:00:${String(from).padStart(2, "0")}.000 --> 00:00:${String(to).padStart(2, "0")}.000\n${text}\n`;
const VTT = `WEBVTT\n\n${cue(1, 0, 28, "Speaker A: 我是张三")}\n${cue(2, 28, 58, "Speaker B: 你好")}`;
const frames = [5, 10, 15, 20, 35, 40, 45, 50].map((t) => ({
	t,
	key: `${folder}/frames/v1/${t}.jpg`,
	keyframe: false,
}));
const run = () =>
	speakerSuggestionsWorkflow({ videoId: "v1", userId: "me", runId: "r1" });
const requests = () =>
	mocks.generate.mock.calls.map(
		([request]) => request.messages[0].content as { type: string }[],
	);
const withImages = () =>
	requests().filter((content) => content.some(({ type }) => type === "image"));
const answer = (value: unknown) => ({ text: JSON.stringify(value) });
const highlights = answer({
	frames: Object.fromEntries(
		frames.map(({ t }, i) => [i + 1, t < 28 ? ["甲"] : ["乙"]]),
	),
	participants: ["甲", "乙", "17楼"],
	rooms: ["17楼"],
});
const context = answer({
	participants: ["丙", "17楼"],
	hints: [{ label: "A", name: "张三", at: 0 }],
});
const respond = (screen: unknown, words: unknown) =>
	mocks.generate.mockImplementation(async ({ messages }) => {
		const isScreen = messages[0].content.some(
			({ type }: { type: string }) => type === "image",
		);
		const value = isScreen ? screen : words;
		if (value instanceof Error) throw value;
		return value;
	});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.objects.clear();
	mocks.objects.set(`${folder}/transcription.vtt`, VTT);
	mocks.objects.set(
		`${folder}/frames.v1.json`,
		JSON.stringify({ version: 1, durationSeconds: 60, frames }),
	);
	mocks.video = {
		id: "v1",
		ownerId: "me",
		transcriptionStatus: "COMPLETE",
		isScreenshot: false,
		source: { type: "webMP4" },
	};
	mocks.edits = [];
	mocks.aiConfigured = true;
	mocks.voicesAvailable = true;
	mocks.hasVoices.mockResolvedValue(false);
	mocks.loadVoices.mockResolvedValue([
		{ personId: "p1", name: "李四", aliases: [], samples: [[0.6, 0.8]] },
	]);
	mocks.compute.mockResolvedValue({ B: [0.6, 0.8] });
	mocks.claim.mockResolvedValue("r1");
	mocks.finish.mockResolvedValue(undefined);
	mocks.materials.mockResolvedValue([]);
	respond(highlights, context);
});

describe("finding out who speaks", () => {
	it("shows all speakers' frames in one request and stores the result", async () => {
		await run();
		expect(withImages()).toHaveLength(1);
		expect(
			withImages()[0]?.filter(({ type }) => type === "image"),
		).toHaveLength(8);
		expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
			suggestions: [
				expect.objectContaining({
					label: "A",
					level: "likely",
					candidates: ["甲"],
				}),
				expect.objectContaining({
					label: "B",
					level: "likely",
					candidates: ["乙"],
				}),
			],
			participants: ["甲", "乙", "丙"],
		});
	});

	it.each([
		["without frames", () => mocks.objects.delete(`${folder}/frames.v1.json`)],
		// The captions moved with the cut, the frames did not.
		["of an edited video", () => mocks.edits.push({ videoId: "v1" })],
	])("uses only the conversation %s", async (_, arrange) => {
		arrange();
		await run();
		expect(withImages()).toHaveLength(0);
		expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
			suggestions: [
				expect.objectContaining({
					label: "A",
					level: "maybe",
					candidates: ["张三"],
				}),
			],
			participants: ["丙", "17楼"],
		});
	});

	it("reads the start of each document, and marks where data begins", async () => {
		mocks.materials.mockResolvedValue([
			{
				name: "议程.pdf",
				pages: [{ text: `参会人：丁 ${"x".repeat(9000)}END` }],
			},
		]);
		await run();
		const text = JSON.stringify(
			requests().find((content) => !withImages().includes(content)),
		);
		expect(text).toContain("参会人：丁");
		expect(text).not.toContain("END");
		expect(text).toContain("<transcript>");
	});

	it("survives one failed request, and reports two", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		respond(new Error("张三"), context);
		await run();
		expect(mocks.finish).toHaveBeenLastCalledWith(
			"v1",
			"r1",
			expect.objectContaining({
				suggestions: [expect.objectContaining({ candidates: ["张三"] })],
			}),
		);
		respond(new Error("张三"), new Error("张三"));
		await run();
		expect(mocks.finish).toHaveBeenLastCalledWith("v1", "r1", null);
		expect(JSON.stringify(log.mock.calls.flat().map(String))).not.toContain(
			"张三",
		);
		log.mockRestore();
	});

	it("drops the result when the speakers changed meanwhile", async () => {
		mocks.generate.mockImplementation(async () => {
			mocks.objects.set(
				`${folder}/transcription.vtt`,
				VTT.replace("Speaker A", "Speaker B").replace(
					"Speaker B: 你好",
					"Speaker A: 你好",
				),
			);
			return context;
		});
		await run();
		// A newer run may own the row by now.
		expect(mocks.finish).not.toHaveBeenCalled();
	});

	it("asks nothing about a single voice", async () => {
		mocks.objects.set(
			`${folder}/transcription.vtt`,
			`WEBVTT\n\n${cue(1, 0, 28, "Speaker A: 你好")}`,
		);
		await run();
		expect(mocks.generate).not.toHaveBeenCalled();
		expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
			suggestions: [],
			participants: [],
		});
	});
});

describe("listening", () => {
	const single = () =>
		mocks.objects.set(
			`${folder}/transcription.vtt`,
			`WEBVTT\n\n${cue(1, 3, 28, "Speaker B: 你好")}`,
		);
	const suggestedFor = (label: string) =>
		mocks.finish.mock.lastCall?.[2].suggestions.find(
			(suggestion: { label: string }) => suggestion.label === label,
		);

	it("starts no voice task when nobody is remembered or none can run", async () => {
		await run();
		mocks.hasVoices.mockResolvedValue(true);
		mocks.voicesAvailable = false;
		await run();
		expect(mocks.compute).not.toHaveBeenCalled();
		expect(mocks.finish).toHaveBeenCalledTimes(2);
	});

	it("suggests somebody the screen does not show", async () => {
		mocks.objects.delete(`${folder}/frames.v1.json`);
		mocks.hasVoices.mockResolvedValue(true);
		await run();
		expect(mocks.hasVoices).toHaveBeenCalledWith("me");
		expect(suggestedFor("B")).toEqual({
			label: "B",
			level: "likely",
			candidates: ["李四"],
			evidence: [{ kind: "voice", at: 28 }],
		});
	});

	it("still suggests from the screen when the voice task fails", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.hasVoices.mockResolvedValue(true);
		mocks.compute.mockRejectedValue(new Error("0.6"));
		await run();
		expect(suggestedFor("A")).toMatchObject({ candidates: ["甲"] });
		expect(log.mock.calls.flat().map(String).join()).toContain(
			"comparing voices failed",
		);
		expect(log.mock.calls.flat().map(String).join()).not.toContain("0.6");
		log.mockRestore();
	});

	it("takes no name for a voice when the recording changed meanwhile", async () => {
		mocks.objects.delete(`${folder}/frames.v1.json`);
		mocks.hasVoices.mockResolvedValue(true);
		mocks.compute.mockImplementation(async () => {
			mocks.video = {
				...mocks.video,
				metadata: { editProcessing: { resultCommitted: true } },
			};
			return { B: [0.6, 0.8] };
		});
		await run();
		expect(suggestedFor("B")).toBeUndefined();
	});

	it("listens to a single voice once somebody is remembered", async () => {
		single();
		mocks.hasVoices.mockResolvedValue(true);
		await run();
		expect(mocks.generate).not.toHaveBeenCalled();
		expect(suggestedFor("B")).toMatchObject({
			level: "likely",
			candidates: ["李四"],
			evidence: [{ kind: "voice", at: 3 }],
		});
	});

	it("is ready without suggestions when that voice is unknown", async () => {
		single();
		mocks.hasVoices.mockResolvedValue(true);
		mocks.compute.mockResolvedValue({ B: [0.8, -0.6] });
		await run();
		expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
			suggestions: [],
			participants: [],
		});
	});
});

describe("starting", () => {
	it("starts one run at a time", async () => {
		expect(await queueSpeakerSuggestions("v1")).toBe("started");
		expect(mocks.start).toHaveBeenCalledTimes(1);
		mocks.claim.mockResolvedValue(null);
		expect(await queueSpeakerSuggestions("v1")).toBe("running");
		expect(mocks.start).toHaveBeenCalledTimes(1);
	});

	it.each([
		[
			"not transcribed",
			() => Object.assign(mocks.video, { transcriptionStatus: null }),
		],
		["a screenshot", () => Object.assign(mocks.video, { isScreenshot: true })],
		["without AI", () => Object.assign(mocks, { aiConfigured: false })],
	])("does nothing for a video %s", async (_, arrange) => {
		arrange();
		expect(await queueSpeakerSuggestions("v1")).toBe("unavailable");
		expect(mocks.claim).not.toHaveBeenCalled();
	});

	it("never throws, and frees the claim when it could not start", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.start.mockRejectedValueOnce(new Error("张三"));
		expect(await queueSpeakerSuggestions("v1")).toBe("unavailable");
		expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", null);
		expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
		log.mockRestore();
	});
});
