import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	recordings: vi.fn(),
	search: vi.fn(),
	advance: vi.fn(),
	end: vi.fn(),
	claim: vi.fn(),
	load: vi.fn(),
	finish: vi.fn(),
	names: vi.fn(),
	hear: vi.fn(),
	hasVoices: vi.fn(),
	start: vi.fn(),
	configured: true,
}));
vi.mock("@/lib/speakers/store", () => ({
	claimComparison: mocks.claim,
	startSearch: mocks.search,
	advanceSearch: mocks.advance,
	endSearch: mocks.end,
	finishSuggestions: mocks.finish,
	loadSpeakerNames: mocks.names,
	loadSuggestions: mocks.load,
	recordingsToCompare: mocks.recordings,
}));
vi.mock("@/lib/speakers/voice-store", () => ({
	hasVoices: mocks.hasVoices,
	voicesToSample: vi.fn(),
}));
vi.mock("@/lib/speakers/hear", () => ({ hearKnownPeople: mocks.hear }));
vi.mock("@/lib/speakers/voice-task", () => ({
	voicesConfigured: () => mocks.configured,
	voicesAvailable: () => true,
}));
vi.mock("@/lib/ai/provider", () => ({ isAiConfigured: () => true }));
vi.mock("@cap/database", () => ({ db: vi.fn() }));
vi.mock("@/workflows/speaker-suggestions", () => ({}));
vi.mock("@/workflows/voice-samples", () => ({}));
vi.mock("workflow/api", () => ({ start: mocks.start }));

import { queueIdentifyPeople } from "@/lib/speakers/queue";
import { identifyPeopleWorkflow } from "@/workflows/identify-people";

const heard = (label: string, name: string, level = "likely") => ({
	label,
	name,
	aliases: [],
	level,
	at: 9,
});
const known = (label: string, level: string, name: string, kind: string) => ({
	label,
	level,
	candidates: [name],
	evidence: [{ kind, at: 3 }],
});
const run = () =>
	identifyPeopleWorkflow({ userId: "me", videoIds: ["v1"], searchId: "s1" });

beforeEach(() => {
	vi.resetAllMocks();
	mocks.configured = true;
	mocks.recordings.mockResolvedValue(["v1", "v2"]);
	mocks.claim.mockResolvedValue("r1");
	mocks.search.mockResolvedValue("s1");
	mocks.hasVoices.mockResolvedValue(true);
	mocks.names.mockResolvedValue({});
	mocks.load.mockResolvedValue({ suggestions: [], participants: ["甲"] });
	mocks.hear.mockResolvedValue([]);
});

it("adds who it hears, and leaves what the screen showed", async () => {
	mocks.names.mockResolvedValue({ N: "王五" });
	mocks.load.mockResolvedValue({
		participants: ["甲"],
		suggestions: [
			known("A", "likely", "甲", "screen"),
			known("B", "maybe", "小强", "conversation"),
			known("C", "likely", "忘了的人", "voice"),
			known("D", "maybe", "丁", "conversation"),
			known("F", "maybe", "己", "screen"),
		],
	});
	mocks.hear.mockResolvedValue([
		heard("A", "乙"),
		heard("B", "张三"),
		heard("D", "李四", "maybe"),
		heard("E", "赵六", "maybe"),
		heard("F", "没来的人"),
	]);
	await run();
	expect(mocks.hear).toHaveBeenCalledWith("v1", "me", expect.any(Function));
	const wants = mocks.hear.mock.lastCall?.[2];
	expect(["A", "N"].filter(wants)).toEqual(["A"]);
	expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
		participants: ["甲"],
		suggestions: [
			known("A", "likely", "甲", "screen"),
			{
				label: "B",
				level: "likely",
				candidates: ["张三"],
				evidence: [{ kind: "voice", at: 9 }],
			},
			known("D", "maybe", "丁", "conversation"),
			{
				label: "E",
				level: "maybe",
				candidates: ["赵六"],
				evidence: [{ kind: "voice", at: 9 }],
			},
			known("F", "maybe", "己", "screen"),
		],
	});
	expect(mocks.advance).toHaveBeenCalledWith("me", "s1");
});

it("leaves a recording to the run that has it", async () => {
	mocks.claim.mockResolvedValue(null);
	await run();
	expect(mocks.hear).not.toHaveBeenCalled();
	expect(mocks.finish).not.toHaveBeenCalled();
	expect(mocks.advance).toHaveBeenCalledTimes(1);
});

it("changes nothing when the recording changed meanwhile", async () => {
	const before = [known("C", "likely", "张三", "voice")];
	mocks.load.mockResolvedValue({ suggestions: before, participants: [] });
	mocks.hear.mockResolvedValue(null);
	await run();
	expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
		suggestions: before,
		participants: [],
	});
});

it("goes on when one recording cannot even be given back", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	mocks.hear.mockRejectedValueOnce(new Error("张三"));
	mocks.finish.mockRejectedValueOnce(new Error("params: 张三"));
	await expect(
		identifyPeopleWorkflow({
			userId: "me",
			videoIds: ["v1", "v2", "v3", "v4", "v5"],
			searchId: "s1",
		}),
	).resolves.toEqual({ found: 0 });
	expect(mocks.advance).toHaveBeenCalledTimes(5);
	expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
	log.mockRestore();
});

it("gives a recording back as it was when listening fails", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const before = [known("C", "likely", "张三", "voice")];
	mocks.load.mockResolvedValue({ suggestions: before, participants: [] });
	mocks.hear.mockRejectedValue(new Error("张三"));
	await run();
	expect(mocks.finish).toHaveBeenCalledWith("v1", "r1", {
		suggestions: before,
		participants: [],
	});
	expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
	log.mockRestore();
});

it("listens to a few recordings at a time", async () => {
	let now = 0;
	let most = 0;
	mocks.hear.mockImplementation(async () => {
		most = Math.max(most, ++now);
		await Promise.resolve();
		now--;
		return [];
	});
	await identifyPeopleWorkflow({
		userId: "me",
		searchId: "s1",
		videoIds: Array.from({ length: 10 }, (_, i) => `v${i}`),
	});
	expect(mocks.finish).toHaveBeenCalledTimes(10);
	expect(most).toBe(4);
});

it("starts one search over the recordings", async () => {
	expect(await queueIdentifyPeople("me")).toBe(2);
	expect(mocks.search).toHaveBeenCalledWith("me", 2);
	expect(mocks.start).toHaveBeenCalledWith(expect.anything(), [
		{ userId: "me", videoIds: ["v1", "v2"], searchId: "s1" },
	]);
	expect(mocks.claim).not.toHaveBeenCalled();
});

it("does not start another while one is under way", async () => {
	mocks.search.mockResolvedValue(null);
	expect(await queueIdentifyPeople("me")).toBeNull();
	expect(mocks.start).not.toHaveBeenCalled();
});

it("does nothing without a voice to look for, or a recording", async () => {
	mocks.hasVoices.mockResolvedValue(false);
	expect(await queueIdentifyPeople("me")).toBe(0);
	mocks.hasVoices.mockResolvedValue(true);
	mocks.recordings.mockResolvedValue([]);
	expect(await queueIdentifyPeople("me")).toBe(0);
	mocks.configured = false;
	expect(await queueIdentifyPeople("me")).toBe(0);
	expect(mocks.search).not.toHaveBeenCalled();
});

it("ends the search when it could not start", async () => {
	mocks.start.mockRejectedValue(new Error("x"));
	await expect(queueIdentifyPeople("me")).rejects.toThrow();
	expect(mocks.end).toHaveBeenCalledWith("me", "s1");
});
