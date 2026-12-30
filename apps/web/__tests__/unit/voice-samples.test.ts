import { Effect, Option } from "effect";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	video: {} as Record<string, unknown> | undefined,
	wanted: vi.fn(),
	store: vi.fn(),
	compute: vi.fn(),
	start: vi.fn(),
	available: true,
	vtt: "",
}));

vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: () => ({ where: async () => (mocks.video ? [mocks.video] : []) }),
		}),
	}),
}));
vi.mock("@cap/web-backend/src/Storage/index", () => ({
	Storage: {
		getAccessForVideo: () =>
			Effect.succeed([
				{
					getObject: () => Effect.succeed(Option.some(mocks.vtt)),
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
vi.mock("@/lib/speakers/store", () => ({}));
vi.mock("@/lib/speakers/voice-store", () => ({
	voicesToSample: mocks.wanted,
	storeVoice: mocks.store,
}));
vi.mock("@/lib/speakers/voice-task", () => ({
	voicesAvailable: () => mocks.available,
	computeVoices: mocks.compute,
}));
vi.mock("@/workflows/speaker-suggestions", () => ({}));
vi.mock("workflow/api", () => ({ start: mocks.start }));

import { queueVoiceSamples } from "@/lib/speakers/queue";
import { voiceSamplesWorkflow } from "@/workflows/voice-samples";

const queue = () => queueVoiceSamples(mocks.video as never);

beforeEach(() => {
	vi.resetAllMocks();
	mocks.video = {
		id: "v1",
		ownerId: "me",
		transcriptionStatus: "COMPLETE",
		source: { type: "webMP4" },
	};
	mocks.available = true;
	mocks.vtt = "WEBVTT\n\n1\n00:00:00.000 --> 00:00:20.000\nSpeaker A: x\n";
	mocks.wanted.mockResolvedValue([{ label: "A", personId: "p1" }]);
	mocks.compute.mockResolvedValue({ A: [0.6, 0.8] });
	mocks.store.mockResolvedValue(true);
});

it("computes only the labels that need a sample, and returns no voice", async () => {
	const result = await voiceSamplesWorkflow({ videoId: "v1" });
	expect(mocks.compute).toHaveBeenCalledWith(
		mocks.video,
		expect.anything(),
		[{ start: 0, end: 20, text: "Speaker A: x" }],
		["A"],
	);
	expect(mocks.store).toHaveBeenCalledWith(
		{ videoId: "v1", label: "A", personId: "p1" },
		[0.6, 0.8],
	);
	expect(result).toEqual({ stored: 1 });
});

it("stores nothing for a label that said too little", async () => {
	mocks.compute.mockResolvedValue({});
	expect(await voiceSamplesWorkflow({ videoId: "v1" })).toEqual({ stored: 0 });
	expect(mocks.store).not.toHaveBeenCalled();
});

it.each([
	["the captions changed", () => Object.assign(mocks, { vtt: "WEBVTT\n" })],
	[
		"an edit is being saved",
		{ metadata: { editProcessing: { resultCommitted: true } } },
	],
	["it is transcribed again", { transcriptionStatus: "PROCESSING" }],
])("stores nothing when %s meanwhile", async (_, change) => {
	mocks.compute.mockImplementation(async () => {
		if (typeof change === "function") change();
		else mocks.video = { ...mocks.video, ...change };
		return { A: [0.6, 0.8] };
	});
	expect(await voiceSamplesWorkflow({ videoId: "v1" })).toEqual({ stored: 0 });
	expect(mocks.store).not.toHaveBeenCalled();
});

it("reports a failure without details", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.compute.mockRejectedValue(new Error("0.6,0.8"));
	expect(await voiceSamplesWorkflow({ videoId: "v1" })).toEqual({ stored: 0 });
	expect(log.mock.calls.flat().map(String).join()).toMatch(/v1/);
	expect(log.mock.calls.flat().map(String).join()).not.toContain("0.6");
	log.mockRestore();
});

it("starts only when there is something to sample", async () => {
	await queue();
	expect(mocks.start).toHaveBeenCalledWith(expect.anything(), [
		{ videoId: "v1" },
	]);
	mocks.wanted.mockResolvedValue([]);
	await queue();
	mocks.available = false;
	await queue();
	expect(mocks.start).toHaveBeenCalledTimes(1);
});

it("never throws when it cannot start", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.start.mockRejectedValue(new Error("张三"));
	await expect(queue()).resolves.toBeUndefined();
	expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
	log.mockRestore();
});
