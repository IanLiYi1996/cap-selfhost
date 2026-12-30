import { Effect, Option } from "effect";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	objects: new Map<string, string>(),
	start: vi.fn(),
	configured: true,
	env: {} as Record<string, string | undefined>,
}));

vi.mock("@cap/env", () => ({ serverEnv: () => mocks.env }));
vi.mock("@/lib/media-tasks", () => ({
	startMediaTask: mocks.start,
	isMediaTaskConfigured: () => mocks.configured,
}));
vi.mock("@/lib/workflow-runtime", () => ({
	runWorkflowPromise: Effect.runPromise,
}));

import { computeVoices, voicesAvailable } from "@/lib/speakers/voice-task";

const bucket = {
	getObject: (key: string) =>
		Effect.sync(() => Option.fromNullable(mocks.objects.get(key))),
	putObject: (key: string, body: string) =>
		Effect.sync(() => {
			mocks.objects.set(key, body);
		}),
	headObject: (key: string) =>
		mocks.objects.has(key) ? Effect.succeed({}) : Effect.fail("missing"),
	deleteObject: (key: string) =>
		Effect.sync(() => {
			mocks.objects.delete(key);
		}),
};
const video = {
	id: "v1",
	ownerId: "me",
	source: { type: "webMP4" },
	bucket: null,
	storageIntegrationId: null,
	isScreenshot: false,
	metadata: null,
};
const cues = [
	{ start: 0, end: 20, text: "Speaker A: 一" },
	{ start: 20, end: 40, text: "Speaker B: 二" },
];
const compute = (labels?: string[]) =>
	computeVoices(video as never, bucket as never, cues, labels);
const recording = "me/v1/result.mp4";

beforeEach(() => {
	vi.useFakeTimers();
	mocks.objects.clear();
	mocks.objects.set(recording, "video");
	mocks.configured = true;
	mocks.env = { CAP_AWS_BUCKET: "own", DATABASE_ENCRYPTION_KEY: "ab" };
	mocks.start.mockReset();
	mocks.start.mockImplementation(async ({ outputKey }) => {
		mocks.objects.set(outputKey, JSON.stringify({ voices: { A: [0.6, 0.8] } }));
	});
});
afterEach(() => {
	vi.useRealTimers();
});

it("sends the windows, returns the voices and leaves nothing behind", async () => {
	let request: unknown;
	mocks.start.mockImplementation(async ({ inputKey, outputKey }) => {
		request = JSON.parse(mocks.objects.get(inputKey) ?? "");
		mocks.objects.set(outputKey, JSON.stringify({ voices: { B: [0.6, 0.8] } }));
	});
	const voices = compute(["B"]);
	await vi.runAllTimersAsync();
	expect(await voices).toEqual({ B: [0.6, 0.8] });
	expect(request).toEqual({
		source: recording,
		windows: { B: [20.1, 23.1, 26.1, 29.1, 32.1, 35.1] },
	});
	expect(mocks.start).toHaveBeenCalledWith({
		bucket: "own",
		mode: "speaker-embeddings",
		inputKey: expect.stringMatching(/^system\/voiceprints\/v1\/.+\/in\.json$/),
		outputKey: expect.stringMatching(
			/^system\/voiceprints\/v1\/.+\/out\.json$/,
		),
	});
	expect([...mocks.objects.keys()]).toEqual([recording]);
});

it.each([
	[
		"the task cannot start",
		async () => {
			throw new Error("no capacity");
		},
	],
	["no answer comes", async () => {}],
	[
		"the answer is broken",
		async ({ outputKey }: { outputKey: string }) => {
			mocks.objects.set(outputKey, "{");
		},
	],
])("deletes its files when %s", async (_, start) => {
	mocks.start.mockImplementation(start);
	const failed = expect(compute()).rejects.toThrow();
	await vi.runAllTimersAsync();
	await failed;
	expect([...mocks.objects.keys()]).toEqual([recording]);
});

it("gives up within eight minutes", async () => {
	mocks.start.mockResolvedValue(undefined);
	const failed = expect(compute()).rejects.toThrow();
	await vi.advanceTimersByTimeAsync(8 * 60 * 1000);
	await failed;
});

it("starts no task without enough speech or without the recording", async () => {
	expect(await compute(["C"])).toEqual({});
	mocks.objects.clear();
	expect(await compute()).toEqual({});
	expect(mocks.start).not.toHaveBeenCalled();
});

it.each([
	["another bucket", { bucket: "b1" }, () => {}],
	["another storage service", { storageIntegrationId: "s1" }, () => {}],
	["a screenshot", { isScreenshot: true }, () => {}],
	[
		"no media tasks",
		{},
		() => {
			mocks.configured = false;
		},
	],
	[
		"no key to encrypt with",
		{},
		() => {
			mocks.env.DATABASE_ENCRYPTION_KEY = undefined;
		},
	],
])("is unavailable with %s", (_, change, arrange) => {
	expect(voicesAvailable(video as never)).toBe(true);
	arrange();
	expect(voicesAvailable({ ...video, ...change } as never)).toBe(false);
});
