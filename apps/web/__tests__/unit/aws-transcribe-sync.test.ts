import { beforeEach, describe, expect, it, vi } from "vitest";

const env = vi.hoisted(() => ({
	CAP_AWS_REGION: "us-east-1",
	TRANSCRIBE_LANGUAGE_OPTIONS: "zh-CN,en-US",
	TRANSCRIBE_SYNC: undefined as string | undefined,
}));
const send = vi.hoisted(() => vi.fn());

vi.mock("@cap/env", () => ({ serverEnv: () => env, buildEnv: {} }));
vi.mock("@aws-sdk/client-transcribe", () => {
	class Command {
		constructor(readonly input: Record<string, unknown>) {}
	}
	return {
		TranscribeClient: class {
			send = send;
		},
		TranscribeAudioCommand: class TranscribeAudioCommand extends Command {},
		StartTranscriptionJobCommand: class StartTranscriptionJobCommand extends Command {},
		GetTranscriptionJobCommand: class GetTranscriptionJobCommand extends Command {},
		DeleteTranscriptionJobCommand: class DeleteTranscriptionJobCommand extends Command {},
		ConflictException: class ConflictException extends Error {},
	};
});

import { runTranscribeJob } from "@/lib/aws-transcribe";
import {
	alignChunks,
	bridgeMerges,
	mergeChunkTranscripts,
	planTranscribeChunks,
	speakerSamples,
	syncLanguage,
	syncLanguageSettings,
	syncVocabularySettings,
	toBatchOutput,
} from "@/lib/aws-transcribe-sync";

const word = (
	content: string,
	start: number,
	end: number,
	speaker: string,
) => ({
	Content: content,
	StartTime: start,
	EndTime: end,
	SpeakerLabel: speaker,
});
const mark = (content: string) => ({ Content: content });

describe("sync language settings", () => {
	it("maps batch codes to the sync API's and rejects languages it lacks", () => {
		expect(syncLanguage("en-US")).toBe("en");
		expect(syncLanguage("en-GB")).toBe("en");
		expect(syncLanguage("zh-CN")).toBe("zh-CN");
		expect(syncLanguage("pt-BR")).toBe("pt");
		expect(syncLanguage("ru-RU")).toBeNull();
	});

	it("identifies between candidates, or uses batch when one is unsupported", () => {
		expect(
			syncLanguageSettings({
				IdentifyLanguage: true,
				LanguageOptions: ["zh-CN", "en-US", "en-GB"],
			}),
		).toEqual({
			LanguageDetectionMode: "IDENTIFY_LANGUAGE",
			LanguageOptions: ["zh-CN", "en"],
		});
		expect(syncLanguageSettings({ LanguageCode: "en-US" })).toEqual({
			Language: "en",
		});
		expect(
			syncLanguageSettings({
				IdentifyLanguage: true,
				LanguageOptions: ["zh-CN", "ru-RU"],
			}),
		).toBeNull();
	});

	it("names the org vocabularies of the candidate languages", () => {
		expect(
			syncVocabularySettings(
				{
					LanguageDetectionMode: "IDENTIFY_LANGUAGE",
					LanguageOptions: ["zh-CN", "en"],
				},
				{
					"zh-CN": "cap-vocab-o-zh-CN",
					"en-US": "cap-vocab-o-en-US",
					"ja-JP": "j",
				},
			),
		).toEqual([
			{ Language: "zh-CN", VocabularyName: "cap-vocab-o-zh-CN" },
			{ Language: "en", VocabularyName: "cap-vocab-o-en-US" },
		]);
	});
});

describe("planTranscribeChunks", () => {
	it("keeps recordings up to the limit whole", () => {
		expect(planTranscribeChunks(3540)).toEqual([
			{ startSeconds: 0, durationSeconds: null },
		]);
	});

	it("cuts longer ones into overlapping chunks within the limit", () => {
		for (const total of [3541, 3829, 5218, 4 * 3600 + 17]) {
			const chunks = planTranscribeChunks(total);
			expect(chunks.length).toBeGreaterThan(1);
			chunks.forEach((chunk, index) => {
				const end =
					chunk.durationSeconds === null
						? total
						: chunk.startSeconds + chunk.durationSeconds;
				expect(end - chunk.startSeconds).toBeLessThanOrEqual(3600);
				const next = chunks[index + 1];
				if (next) expect(end - next.startSeconds).toBe(60);
			});
			expect(chunks.at(-1)?.durationSeconds).toBeNull();
		}
	});
});

describe("mergeChunkTranscripts", () => {
	it("hands over mid-overlap and carries speakers across chunks", () => {
		const merged = mergeChunkTranscripts(
			[
				{
					startSeconds: 0,
					languageCode: "zh-CN",
					items: [
						word("你好", 10, 11, "spk_1"),
						mark("，"),
						word("早", 100, 110, "spk_0"),
						word("上", 115, 125, "spk_1"),
						word("好", 135, 150, "spk_0"),
					],
				},
				{
					startSeconds: 100,
					languageCode: "zh-CN",
					items: [
						word("早", 0, 10, "spk_3"),
						word("上", 15, 25, "spk_0"),
						word("好", 35, 50, "spk_3"),
						mark("。"),
						word("新人", 70, 72, "spk_1"),
					],
				},
			],
			60,
		);
		const items = merged.results.items;
		expect(items.map((item) => item.alternatives[0]?.content)).toEqual([
			"你好",
			"，",
			"早",
			"上",
			"好",
			"。",
			"新人",
		]);
		// The first chunk's labels are numbered in order of appearance.
		expect(
			items.map((item) => "speaker_label" in item && item.speaker_label),
		).toEqual(["spk_0", false, "spk_1", "spk_0", "spk_1", false, "spk_2"]);
		expect(items[4]).toMatchObject({ start_time: "135.000" });
		expect(merged.results.language_code).toBe("zh-CN");
	});

	it("keeps one mark from a run of bare punctuation", () => {
		const merged = mergeChunkTranscripts([
			{
				startSeconds: 0,
				languageCode: "en-US",
				items: [word("so", 1, 2, "spk_0"), mark("."), mark("."), mark(",")],
			},
		]);
		expect(merged.results.items).toHaveLength(2);
	});
});

describe("speaker bridge", () => {
	// spk_1 of the second chunk is silent in the overlap, so the overlap alone
	// takes them for someone new.
	const chunks = [
		{
			startSeconds: 0,
			languageCode: "zh-CN",
			items: [
				word("甲说", 0, 5, "spk_0"),
				word("乙说", 10, 16, "spk_1"),
				word("甲又说", 100, 130, "spk_0"),
			],
		},
		{
			startSeconds: 100,
			languageCode: "zh-CN",
			items: [
				word("甲又说", 0, 30, "spk_0"),
				word("乙后来说", 70, 80, "spk_1"),
				word("丙说", 90, 95, "spk_2"),
			],
		},
	];

	it("samples each speaker's longest stretches, at most 12 s each", () => {
		const aligned = alignChunks(chunks, 60);
		expect(speakerSamples(aligned.items)).toEqual([
			{ speaker: "spk_0", startSeconds: 0, durationSeconds: 5 },
			{ speaker: "spk_1", startSeconds: 10, durationSeconds: 6 },
			{ speaker: "spk_0", startSeconds: 100, durationSeconds: 12 },
			{ speaker: "spk_2", startSeconds: 170, durationSeconds: 10 },
			{ speaker: "spk_3", startSeconds: 190, durationSeconds: 5 },
		]);
	});

	it("merges a later speaker whose voice matches an earlier one", () => {
		const aligned = alignChunks(chunks, 60);
		const samples = speakerSamples(aligned.items);
		// Samples back to back with 1 s gaps: 0-5, 6-12, 13-25, 26-36, 37-42.
		const compiled = [
			word("a", 1, 2, "spk_0"),
			word("b", 7, 8, "spk_1"),
			word("c", 14, 15, "spk_0"),
			word("d", 27, 28, "spk_1"),
			word("e", 38, 39, "spk_2"),
		];
		const merges = bridgeMerges(aligned, samples, compiled);
		expect([...merges]).toEqual([["spk_2", "spk_1"]]);
		const output = toBatchOutput(aligned.items, null, merges);
		expect(
			output.results.items.map((item) =>
				"speaker_label" in item ? item.speaker_label : null,
			),
		).toEqual(["spk_0", "spk_1", "spk_0", "spk_1", "spk_2"]);
	});

	it("never merges two speakers heard in the same chunk", () => {
		const aligned = alignChunks(chunks, 60);
		const samples = speakerSamples(aligned.items);
		const sameVoice = [1, 7, 14, 27, 38].map((at) =>
			word("x", at, at + 1, "spk_0"),
		);
		const merges = bridgeMerges(aligned, samples, sameVoice);
		// spk_0 shares chunk 2 with spk_2 and spk_3, which are both new there,
		// so only one of them can join spk_1.
		expect([...merges]).toEqual([["spk_2", "spk_1"]]);
	});
});

describe("runTranscribeJob with the sync API", () => {
	const syncResponse = {
		TranscriptResponse: {
			Metadata: { LanguageCode: "zh-CN" },
			Results: { Items: [word("你好", 1, 2, "spk_0"), mark("。")] },
		},
	};
	const base = () => {
		const writes: string[] = [];
		const cleanup = vi.fn(async () => {});
		return {
			writes,
			cleanup,
			params: {
				bucket: "recordings",
				inputKey: "u/v/audio-temp.mp3",
				outputKey: "u/v/transcribe.transcript.v1.json",
				jobName: "cap-v-transcript-v1",
				language: "auto",
				vocabularies: { "zh-CN": "cap-vocab-o-zh-CN" },
				readOutput: async () => writes.at(-1) ?? null,
				maxWaitMs: 0,
				sync: {
					durationSeconds: 120,
					chunkKey: vi.fn(),
					writeOutput: async (output: string) => {
						writes.push(output);
					},
					cleanup,
				},
			},
		};
	};

	beforeEach(() => {
		send.mockReset();
		env.TRANSCRIBE_SYNC = undefined;
	});

	it("transcribes the whole file in one request and stores the result", async () => {
		send.mockResolvedValueOnce(syncResponse);
		const { params, writes, cleanup } = base();
		const result = await runTranscribeJob(params);

		expect(result.words).toEqual([
			expect.objectContaining({
				text: "你好。",
				start: 1,
				end: 2,
				speaker: "A",
			}),
		]);
		expect(result.language).toBe("zh");
		const [command] = send.mock.calls[0] ?? [];
		expect(command.constructor.name).toBe("TranscribeAudioCommand");
		expect(command.input).toMatchObject({
			Media: { MediaFileUri: "s3://recordings/u/v/audio-temp.mp3" },
			LanguageDetectionMode: "IDENTIFY_LANGUAGE",
			LanguageOptions: ["zh-CN", "en"],
			VocabularySettings: [
				{ Language: "zh-CN", VocabularyName: "cap-vocab-o-zh-CN" },
			],
		});
		expect(params.sync.chunkKey).not.toHaveBeenCalled();
		expect(writes).toHaveLength(1);
		expect(cleanup).toHaveBeenCalled();
	});

	it("cuts recordings over an hour into chunks", async () => {
		send.mockResolvedValue(syncResponse);
		const { params } = base();
		params.sync.durationSeconds = 5218;
		params.sync.chunkKey.mockImplementation(
			async (_chunk: unknown, index: number) => `u/v/chunk-${index}.mp3`,
		);
		await runTranscribeJob(params);
		expect(params.sync.chunkKey).toHaveBeenCalledTimes(2);
		expect(send).toHaveBeenCalledTimes(2);
	});

	it("falls back to a batch job when the sync request fails", async () => {
		send.mockImplementation(
			async (command: { constructor: { name: string } }) => {
				if (command.constructor.name === "TranscribeAudioCommand") {
					throw new Error("ThrottlingException");
				}
				return {};
			},
		);
		const { params, cleanup } = base();
		await expect(runTranscribeJob(params)).rejects.toThrow(/did not finish/);
		expect(
			send.mock.calls.map(([command]) => command.constructor.name),
		).toContain("StartTranscriptionJobCommand");
		expect(cleanup).toHaveBeenCalled();
	});

	it("uses batch only when sync is switched off", async () => {
		env.TRANSCRIBE_SYNC = "false";
		send.mockResolvedValue({});
		const { params } = base();
		await expect(runTranscribeJob(params)).rejects.toThrow();
		expect(
			send.mock.calls.map(([command]) => command.constructor.name),
		).not.toContain("TranscribeAudioCommand");
	});
});
