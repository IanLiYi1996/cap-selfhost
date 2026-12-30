import { Effect, Option } from "effect";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	suggest: vi.fn(),
	headObject: vi.fn(),
}));

vi.mock("@cap/env", () => ({ serverEnv: () => ({}) }));
vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: () => ({
				where: () => ({
					limit: async () => [
						{ id: "v1", ownerId: "me", source: { type: "webMP4" } },
					],
				}),
			}),
		}),
	}),
}));
vi.mock("@cap/web-backend/src/Storage/index", () => ({
	Storage: {
		getAccessForVideo: () =>
			Effect.succeed([
				{
					getObject: () => Effect.succeed(Option.none()),
					headObject: mocks.headObject,
					deleteObject: () => Effect.void,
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
vi.mock("@/lib/knowledge/queue", () => ({ queueKnowledgeIndex: vi.fn() }));
vi.mock("@/lib/media-tasks", () => ({
	startMediaTask: async () => {
		throw new Error("no capacity");
	},
}));
vi.mock("@/lib/speakers/queue", () => ({
	queueSpeakerSuggestions: mocks.suggest,
}));

import { visualTimelineWorkflow } from "@/workflows/visual-timeline";

const run = (suggestSpeakers?: boolean) =>
	visualTimelineWorkflow({ videoId: "v1", userId: "me", suggestSpeakers });

beforeEach(() => {
	mocks.suggest.mockReset();
	mocks.headObject.mockReturnValue(Effect.fail(new Error("missing")));
});

it("asks for speaker suggestions when a recording has no usable screen", async () => {
	await run(true);
	expect(mocks.suggest).toHaveBeenCalledWith("v1");
});

it("asks for them even when extracting frames failed", async () => {
	mocks.headObject.mockReturnValue(Effect.succeed({}));
	await expect(run(true)).rejects.toThrow("no capacity");
	expect(mocks.suggest).toHaveBeenCalledWith("v1");
});

// A question about an old recording builds its timeline too.
it("does not ask unless a transcription started it", async () => {
	await run();
	expect(mocks.suggest).not.toHaveBeenCalled();
});
