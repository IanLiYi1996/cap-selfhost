import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	files: new Map<string, unknown>(),
	start: vi.fn(),
	finish: vi.fn(),
	workflow: vi.fn(),
}));

vi.mock("@/lib/speakers/voice-files", () => ({
	voiceFiles: () => ({
		read: async (key: string) => mocks.files.get(key) ?? null,
		write: async (key: string, body: unknown) => {
			mocks.files.set(key, body);
		},
		remove: async (key: string) => {
			mocks.files.delete(key);
		},
	}),
}));
vi.mock("@/lib/media-tasks", () => ({
	startMediaTask: mocks.start,
	isMediaTaskConfigured: () => true,
}));
vi.mock("@cap/env", () => ({ serverEnv: () => ({ CAP_AWS_BUCKET: "own" }) }));
vi.mock("@/lib/speakers/voice-store", () => ({
	finishVoiceUpload: mocks.finish,
}));

import { uploadKey } from "@/lib/speakers/voice-task";
import { voiceUploadWorkflow } from "@/workflows/voice-upload";

const run = async () => {
	const done = voiceUploadWorkflow({ uploadId: "u1" });
	await vi.runAllTimersAsync();
	return done;
};
const answer = (value: unknown) =>
	mocks.start.mockImplementation(async ({ outputKey }) => {
		mocks.files.set(outputKey, JSON.stringify(value));
	});

beforeEach(() => {
	vi.useFakeTimers();
	vi.resetAllMocks();
	mocks.files.clear();
	mocks.files.set(uploadKey("u1"), "audio");
	mocks.finish.mockResolvedValue(true);
	answer({ voices: { voice: [0.6, 0.8] }, likeness: { voice: 0.8 } });
});
afterEach(() => {
	vi.useRealTimers();
});

it("keeps the voice, and neither the audio nor a trace of it", async () => {
	let request: unknown;
	mocks.start.mockImplementation(async ({ inputKey, outputKey, mode }) => {
		expect(mode).toBe("speaker-embeddings");
		request = JSON.parse(String(mocks.files.get(inputKey)));
		mocks.files.set(
			outputKey,
			JSON.stringify({
				voices: { voice: [0.6, 0.8] },
				likeness: { voice: 0.8 },
			}),
		);
	});
	expect(await run()).toEqual({ outcome: "ready" });
	expect(request).toEqual({
		source: uploadKey("u1"),
		windows: { voice: null },
	});
	expect(mocks.finish).toHaveBeenCalledWith("u1", { voice: [0.6, 0.8] });
	expect(mocks.files.size).toBe(0);
});

it.each([
	["too little speech", { voices: {}, likeness: {} }, "short"],
	[
		"more than one voice",
		{ voices: { voice: [1, 0] }, likeness: { voice: 0.49 } },
		"mixed",
	],
	[
		"a file without sound",
		{ voices: {}, likeness: {}, unreadable: true },
		"unreadable",
	],
])("refuses %s", async (_, value, reason) => {
	answer(value);
	expect(await run()).toEqual({ outcome: reason });
	expect(mocks.finish).toHaveBeenCalledWith("u1", { reason });
	expect(mocks.files.size).toBe(0);
});

it("reports a failure without details, and still deletes the audio", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.start.mockRejectedValue(new Error("张三"));
	expect(await run()).toEqual({ outcome: "error" });
	expect(mocks.finish).toHaveBeenCalledWith("u1", { reason: "error" });
	expect(mocks.files.size).toBe(0);
	expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
	log.mockRestore();
});
