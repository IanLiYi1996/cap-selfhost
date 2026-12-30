import { Effect, Option } from "effect";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	user: vi.fn(),
	crossSite: vi.fn(),
	video: null as Record<string, unknown> | null,
	vtt: null as string | null,
	names: vi.fn(),
	save: vi.fn(),
	suggestions: vi.fn(),
	people: vi.fn(),
	queue: vi.fn(),
	reindex: vi.fn(),
	summary: vi.fn(),
	limited: vi.fn(),
	deleteTranslations: vi.fn(),
	aiConfigured: true,
	voices: true,
	wanted: vi.fn(),
	sample: vi.fn(),
}));

vi.mock("next/cache", () => ({ revalidatePath: () => {} }));
vi.mock("@cap/database/auth/session", () => ({ getCurrentUser: mocks.user }));
vi.mock("@cap/database/auth/request-site", () => ({
	isCrossSiteCookieWrite: mocks.crossSite,
}));
vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: () => ({ where: async () => (mocks.video ? [mocks.video] : []) }),
		}),
	}),
}));
vi.mock("@cap/web-backend", () => ({
	Storage: {
		getAccessForVideo: () =>
			Effect.succeed([
				{ getObject: () => Effect.succeed(Option.fromNullable(mocks.vtt)) },
			]),
	},
}));
vi.mock("@/lib/workflow-runtime", () => ({
	runWorkflowPromise: Effect.runPromise,
}));
vi.mock("@/lib/video-storage", () => ({
	decodeStorageVideo: (video: unknown) => video,
}));
vi.mock("@/lib/ai/provider", () => ({
	isAiConfigured: () => mocks.aiConfigured,
}));
vi.mock("@/lib/speakers/store", () => ({
	loadSpeakerNames: mocks.names,
	saveSpeakerNames: mocks.save,
	loadSuggestions: mocks.suggestions,
	listPeople: mocks.people,
}));
vi.mock("@/lib/speakers/queue", () => ({
	queueSpeakerSuggestions: mocks.queue,
	queueVoiceSamples: mocks.sample,
}));
vi.mock("@/lib/speakers/voice-task", () => ({
	voicesAvailable: () => mocks.voices,
}));
vi.mock("@/lib/speakers/voice-store", () => ({
	voicesToSample: mocks.wanted,
}));
vi.mock("@/lib/speakers/summary", () => ({
	updateSummaryForNames: mocks.summary,
}));
vi.mock("@/lib/speakers/transcript", () => ({
	deleteTranslations: mocks.deleteTranslations,
}));
vi.mock("@/lib/knowledge/queue", () => ({
	queueKnowledgeIndex: mocks.reindex,
}));
vi.mock("@/lib/processing-retry-limit", () => ({
	PROCESSING_RETRY_RATE_MESSAGE: "Try again later.",
	processingRetryLimited: mocks.limited,
}));

import { GET, POST, PUT } from "@/app/api/videos/[videoId]/speakers/route";

const props = { params: Promise.resolve({ videoId: "v1" }) };
const get = () => GET(new Request("https://cap.test/api"), props);
const versionNow = async () => (await (await get()).json()).version as string;
const put = async (names: unknown, version?: string, remember?: unknown) =>
	PUT(
		new Request("https://cap.test/api", {
			method: "PUT",
			body: JSON.stringify({
				names,
				remember,
				version: version ?? (await versionNow()),
			}),
		}),
		props,
	);
const post = (body?: unknown) =>
	POST(
		new Request("https://cap.test/api", {
			method: "POST",
			...(body ? { body: JSON.stringify(body) } : {}),
		}),
		props,
	);

beforeEach(() => {
	vi.resetAllMocks();
	mocks.user.mockResolvedValue({ id: "me" });
	mocks.crossSite.mockReturnValue(false);
	mocks.video = { id: "v1", ownerId: "me", transcriptionStatus: "COMPLETE" };
	mocks.vtt =
		"WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\nSpeaker A: x\n\n2\n00:00:01.000 --> 00:00:02.000\nSpeaker B: y\n\n3\n00:00:02.000 --> 00:00:04.000\nSpeaker A: z\n";
	mocks.names.mockResolvedValue({});
	mocks.save.mockResolvedValue({ A: "张三" });
	mocks.suggestions.mockResolvedValue(null);
	mocks.people.mockResolvedValue([
		{ id: "p1", name: "张三", aliases: [], voices: 0, uploads: [] },
	]);
	mocks.queue.mockResolvedValue("started");
	mocks.summary.mockResolvedValue("updating");
	mocks.limited.mockResolvedValue(false);
	mocks.deleteTranslations.mockResolvedValue(undefined);
	mocks.aiConfigured = true;
	mocks.voices = true;
	mocks.wanted.mockResolvedValue([]);
});

describe("access", () => {
	it.each([
		["signed out", () => mocks.user.mockResolvedValue(null), 401],
		["someone else", () => mocks.user.mockResolvedValue({ id: "x" }), 404],
		["no such video", () => Object.assign(mocks, { video: null }), 404],
	])("refuses %s", async (_, arrange, status) => {
		arrange();
		for (const respond of [
			get,
			() => put({ A: { name: "张三" } }, "v"),
			() => post(),
		]) {
			expect((await respond()).status).toBe(status);
		}
		expect(mocks.save).not.toHaveBeenCalled();
		expect(mocks.people).not.toHaveBeenCalled();
	});

	it("refuses writes from other sites", async () => {
		mocks.crossSite.mockReturnValue(true);
		expect((await put({ A: { name: "张三" } }, "v")).status).toBe(401);
		expect((await post()).status).toBe(401);
	});
});

describe("GET", () => {
	it("lists the voices, who they are, and what is suggested", async () => {
		mocks.names.mockResolvedValue({ B: "李四" });
		mocks.suggestions.mockResolvedValue({
			status: "ready",
			suggestions: [{ label: "A" }],
			participants: ["甲"],
		});
		const response = await get();
		expect(response.headers.get("Cache-Control")).toBe("no-store");
		expect(await response.json()).toEqual({
			speakers: [
				{ label: "A", share: 0.75, sampleAt: 2, name: null, voice: "short" },
				{ label: "B", share: 0.25, sampleAt: 1, name: "李四", voice: "short" },
			],
			suggestions: [{ label: "A" }],
			participants: ["甲"],
			people: ["张三"],
			status: "ready",
			canSuggest: true,
			voice: { available: true, remembered: [] },
			version: expect.stringMatching(/^[0-9a-f]{16}$/),
		});
	});

	it("has nothing to name without labels", async () => {
		mocks.vtt = null;
		expect(await (await get()).json()).toMatchObject({
			speakers: [],
			status: "none",
			canSuggest: false,
		});
	});
});

describe("PUT", () => {
	it("saves, and updates everything made from the transcript", async () => {
		const response = await put({
			A: { name: " 张三 ", screenName: "Zhang, San" },
			B: null,
		});
		expect(await response.json()).toEqual({
			names: { A: "张三" },
			summary: "updating",
		});
		expect(mocks.save).toHaveBeenCalledWith(
			expect.objectContaining({ id: "v1", ownerId: "me" }),
			{ A: { name: "张三", screenName: "Zhang, San" }, B: null },
			expect.any(Function),
			{},
		);
		expect(mocks.deleteTranslations).toHaveBeenCalledTimes(1);
		expect(mocks.reindex).toHaveBeenCalledWith("v1");
		expect(mocks.summary).toHaveBeenCalledWith(expect.anything(), {
			names: { A: "张三" },
			before: {},
			mayGenerate: expect.any(Function),
		});
	});

	it.each([
		["an unknown label", { Z: { name: "张三" } }],
		["an unusable name", { A: { name: "a:b" }, B: { name: "李四" } }],
		["no names", {}],
		["a list", ["x"]],
		["nothing", undefined],
	])("refuses %s and saves nothing", async (_, names) => {
		expect((await put(names)).status).toBe(422);
		expect(mocks.save).not.toHaveBeenCalled();
	});

	it("refuses names chosen for other speakers", async () => {
		const version = await versionNow();
		mocks.vtt = String(mocks.vtt)
			.replaceAll("Speaker A", "Speaker X")
			.replaceAll("Speaker B", "Speaker A")
			.replaceAll("Speaker X", "Speaker B");
		const response = await put({ A: { name: "张三" } }, version);
		expect(response.status).toBe(409);
		expect(mocks.save).not.toHaveBeenCalled();
	});

	it("looks once more while the video is locked", async () => {
		mocks.save.mockImplementation(async (_video, _names, isCurrent) => {
			expect(await isCurrent()).toBe(true);
			mocks.vtt = "WEBVTT\n";
			expect(await isCurrent()).toBe(false);
			return null;
		});
		expect((await put({ A: { name: "张三" } })).status).toBe(409);
		expect(mocks.summary).not.toHaveBeenCalled();
	});

	it("keeps the names when the summary has to wait", async () => {
		for (const summary of ["busy", "limited"]) {
			mocks.summary.mockResolvedValue(summary);
			expect(await (await put({ A: { name: "张三" } })).json()).toEqual({
				names: { A: "张三" },
				summary,
			});
		}
		mocks.limited.mockResolvedValue(true);
		expect(await mocks.summary.mock.lastCall?.[1].mayGenerate()).toBe(false);
	});

	it("keeps the names when later steps fail", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.deleteTranslations.mockRejectedValue(new Error("张三"));
		mocks.summary.mockRejectedValue(new Error("张三"));
		expect(await (await put({ A: { name: "张三" } })).json()).toEqual({
			names: { A: "张三" },
			summary: "limited",
		});
		// Database errors quote their parameters, which are names here.
		expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
		log.mockRestore();
	});

	it("does not write a summary again for names that stay the same", async () => {
		mocks.names.mockResolvedValue({ A: "张三" });
		const response = await put({ A: { name: "张三" } });
		expect(await response.json()).toMatchObject({ summary: "unavailable" });
		expect(mocks.summary).not.toHaveBeenCalled();
	});
});

describe("remembering voices", () => {
	const longVtt =
		"WEBVTT\n\n1\n00:00:00.000 --> 00:00:20.000\nSpeaker A: x\n\n2\n00:00:20.000 --> 00:00:22.000\nSpeaker B: y\n";
	const remembered = {
		id: "p1",
		name: "张三",
		aliases: ["Zhang, San"],
		voices: 2,
		uploads: [],
		remembered: true,
	};

	it("says whose voice is remembered, and nothing about how it sounds", async () => {
		mocks.people.mockResolvedValue([
			remembered,
			{
				id: "p2",
				name: "李四",
				aliases: [],
				voices: 0,
				uploads: [],
				remembered: false,
			},
		]);
		expect((await (await get()).json()).voice).toEqual({
			available: true,
			remembered: ["张三", "Zhang, San"],
		});
		mocks.voices = false;
		expect((await (await get()).json()).voice).toEqual({
			available: false,
			remembered: [],
		});
	});

	it("says which voices are still to be kept, and which cannot be", async () => {
		mocks.vtt = longVtt;
		const voicesOf = async () =>
			(await (await get()).json()).speakers.map(
				({ label, voice }: { label: string; voice: unknown }) => [label, voice],
			);
		expect(await voicesOf()).toEqual([
			["A", null],
			["B", "short"],
		]);
		mocks.wanted.mockResolvedValue([{ label: "A", personId: "p1" }]);
		expect(await voicesOf()).toEqual([
			["A", "missing"],
			["B", "short"],
		]);
	});

	it("offers to look at a single voice once somebody is remembered", async () => {
		mocks.vtt = "WEBVTT\n\n1\n00:00:00.000 --> 00:00:01.000\nSpeaker A: x\n";
		expect((await (await get()).json()).canSuggest).toBe(false);
		mocks.people.mockResolvedValue([remembered]);
		expect((await (await get()).json()).canSuggest).toBe(true);
		mocks.voices = false;
		expect((await (await get()).json()).canSuggest).toBe(false);
	});

	it("saves the consent with the names, then takes a sample", async () => {
		await put({ A: { name: "张三" } }, undefined, { A: "张三" });
		expect(mocks.save).toHaveBeenCalledWith(
			expect.anything(),
			{ A: { name: "张三" } },
			expect.any(Function),
			{ A: "张三" },
		);
		expect(mocks.sample).toHaveBeenCalledWith(
			expect.objectContaining({ id: "v1" }),
		);
	});

	it("takes no sample when the consent was for somebody else", async () => {
		mocks.save.mockResolvedValue(null);
		mocks.names.mockResolvedValue({ A: "李四" });
		expect((await put({}, undefined, { A: "张三" })).status).toBe(409);
		expect(mocks.sample).not.toHaveBeenCalled();
	});

	it("leaves the summary alone when no name changed", async () => {
		mocks.names.mockResolvedValue({ A: "张三" });
		const response = await put({}, undefined, { A: "张三" });
		expect(await response.json()).toEqual({
			names: { A: "张三" },
			summary: "unavailable",
		});
		expect(mocks.sample).toHaveBeenCalledTimes(1);
		expect(mocks.summary).not.toHaveBeenCalled();
	});

	it("samples again by itself for someone already remembered", async () => {
		await put({ A: { name: "张三" } });
		expect(mocks.sample).toHaveBeenCalledTimes(1);
	});

	it("can try again to take a missing sample", async () => {
		expect(await (await post({ update: "voices" })).json()).toEqual({
			ok: true,
		});
		expect(mocks.sample).toHaveBeenCalledTimes(1);
		expect(mocks.queue).not.toHaveBeenCalled();
		mocks.limited.mockResolvedValue(true);
		expect((await post({ update: "voices" })).status).toBe(429);
		expect(mocks.sample).toHaveBeenCalledTimes(1);
	});

	it.each([
		["a label without a name", {}, { A: "张三" }, {}],
		["a name being cleared", { A: null }, { A: "张三" }, { A: "张三" }],
		["an unknown label", { A: { name: "张三" } }, { Z: "张三" }, {}],
		["something else", { A: { name: "张三" } }, "A", {}],
		["a list", { A: { name: "张三" } }, ["A"], {}],
		["a label without saying whose", { A: { name: "张三" } }, { A: 1 }, {}],
	])("refuses to remember %s", async (_, names, remember, before) => {
		mocks.names.mockResolvedValue(before);
		expect((await put(names, undefined, remember)).status).toBe(422);
		expect(mocks.save).not.toHaveBeenCalled();
	});

	it("refuses to remember a voice where none can be computed", async () => {
		mocks.voices = false;
		const names = { A: { name: "张三" } };
		expect((await put(names, undefined, { A: "张三" })).status).toBe(422);
		expect(mocks.save).not.toHaveBeenCalled();
	});
});

it("POST starts looking for suggestions", async () => {
	expect(await (await post()).json()).toEqual({ status: "started" });
	mocks.limited.mockResolvedValue(true);
	expect((await post()).status).toBe(429);
	expect(mocks.queue).toHaveBeenCalledTimes(1);
});

it("POST can bring the summary up to date later", async () => {
	mocks.names.mockResolvedValue({ A: "张三" });
	mocks.summary.mockResolvedValue("kept");
	expect(await (await post({ update: "summary" })).json()).toEqual({
		summary: "kept",
	});
	expect(mocks.summary).toHaveBeenCalledWith(expect.anything(), {
		names: { A: "张三" },
		before: {},
		mayGenerate: expect.any(Function),
	});
	expect(mocks.queue).not.toHaveBeenCalled();
});
