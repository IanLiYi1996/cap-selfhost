import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	names: vi.fn(),
	objects: new Map<string, string>(),
	user: { id: "me" } as { id: string } | null,
}));

vi.mock("@/lib/speakers/store", () => ({ loadSpeakerNames: mocks.names }));
vi.mock("@/lib/workflow-runtime", () => ({
	runWorkflowPromise: Effect.runPromise,
}));
vi.mock("@/lib/server", () => ({ runPromise: Effect.runPromise }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@cap/database/auth/session", () => ({
	getCurrentUser: async () => mocks.user,
}));
vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: () => ({
				where: async () => [{ video: { id: "v1", ownerId: "me" } }],
			}),
		}),
	}),
}));
vi.mock("@/lib/video-storage", () => ({
	decodeStorageVideo: (video: unknown) => video,
}));
vi.mock("@cap/web-backend", () => ({
	Storage: { getAccessForVideo: () => Effect.succeed([bucket]) },
}));

import { editTranscriptEntry } from "@/actions/videos/edit-transcript";
import {
	deleteTranslations,
	transcriptDownloadKey,
	withSpeakerNames,
} from "@/lib/speakers/transcript";
import type { Bucket } from "@/lib/video-materials/storage";

const { objects } = mocks;
const bucket = {
	getObject: (key: string) =>
		Effect.succeed(Option.fromNullable(objects.get(key))),
	putObject: (key: string, body: string) =>
		Effect.sync(() => void objects.set(key, body)),
	listObjects: ({ prefix }: { prefix: string }) =>
		Effect.succeed({
			Contents: [...objects.keys()]
				.filter((key) => key.startsWith(prefix))
				.map((Key) => ({ Key })),
		}),
	deleteObjects: (list: { Key: string }[]) =>
		Effect.sync(() => {
			for (const { Key } of list) objects.delete(Key);
		}),
} as unknown as Bucket;

const video = { id: "v1", ownerId: "me" };
const RAW = "me/v1/transcription.vtt";
const COPY = "me/v1/named-transcript.vtt";
const vtt = (text: string) =>
	`WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\n${text}\n`;

beforeEach(() => {
	objects.clear();
	objects.set(RAW, vtt("Speaker A: 你好"));
	mocks.names.mockReset().mockResolvedValue({ A: "张三" });
});

describe("reading", () => {
	it("shows names, and labels when names cannot be read", async () => {
		expect(await withSpeakerNames("v1", vtt("Speaker A: 你好"))).toBe(
			vtt("张三: 你好"),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mocks.names.mockRejectedValue(new Error("down"));
		expect(await withSpeakerNames("v1", vtt("Speaker A: 你好"))).toBe(
			vtt("Speaker A: 你好"),
		);
		expect(JSON.stringify(warn.mock.calls)).not.toContain("你好");
		warn.mockRestore();
	});
});

describe("downloads", () => {
	it("are the stored file until someone is named, then a fresh copy", async () => {
		mocks.names.mockResolvedValue({});
		expect(await transcriptDownloadKey(bucket, video)).toBe(RAW);
		mocks.names.mockResolvedValue({ A: "张三" });
		expect(await transcriptDownloadKey(bucket, video)).toBe(COPY);
		expect(objects.get(COPY)).toBe(vtt("张三: 你好"));
		mocks.names.mockResolvedValue({ A: "张叁" });
		await transcriptDownloadKey(bucket, video);
		expect(objects.get(COPY)).toBe(vtt("张叁: 你好"));
	});

	it("do not exist without a transcript", async () => {
		objects.clear();
		expect(await transcriptDownloadKey(bucket, video)).toBeNull();
	});
});

it("removes copies that hold old names, and nothing else", async () => {
	for (const key of [
		"me/v1/transcription.en.vtt",
		"me/v1/transcription.edit.v3.json",
		"me/v1/translation-status/en.1.json",
		COPY,
	]) {
		objects.set(key, "x");
	}
	await deleteTranslations(bucket, video);
	expect([...objects.keys()].sort()).toEqual([
		"me/v1/transcription.edit.v3.json",
		RAW,
	]);
});

describe("editing a line on the page", () => {
	it("stores the label, not the name", async () => {
		await editTranscriptEntry("v1" as never, 1, "张三: 您好");
		expect(objects.get(RAW)).toContain("\nSpeaker A: 您好");
	});

	it("fails rather than store a name when names cannot be read", async () => {
		mocks.names.mockRejectedValue(new Error("down"));
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		expect(
			(await editTranscriptEntry("v1" as never, 1, "张三: 您好")).success,
		).toBe(false);
		expect(objects.get(RAW)).toBe(vtt("Speaker A: 你好"));
		error.mockRestore();
	});
});
