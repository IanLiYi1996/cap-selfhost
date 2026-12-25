import { beforeEach, describe, expect, it, vi } from "vitest";

const send = vi.hoisted(() => vi.fn());
const store = vi.hoisted(() => ({
	vocabularies: {} as Record<string, string>,
	corrections: [] as { wrong: string; right: string }[],
}));

vi.mock("@cap/env", () => ({
	serverEnv: () => ({
		CAP_AWS_REGION: "us-east-1",
		TRANSCRIBE_LANGUAGE_OPTIONS: "zh-CN,en-US",
	}),
	buildEnv: {},
}));
vi.mock("@aws-sdk/client-transcribe", () => ({
	TranscribeClient: class {
		send = send;
	},
	TranscribeAudioCommand: class {
		constructor(readonly input: Record<string, unknown>) {}
	},
}));
vi.mock("@aws-sdk/client-s3", () => ({
	S3Client: class {
		send = async () => {
			throw new Error("NotFound");
		};
	},
	HeadObjectCommand: class {},
	PutObjectCommand: class {},
}));
vi.mock("@/lib/transcribe-vocabulary-store", () => ({
	readyVocabularies: async () => store.vocabularies,
	correctionRules: async () => store.corrections,
}));

import {
	clipVocabularySettings,
	transcribeMeetingClip,
} from "@/lib/meetings/aws-clip";
import { wavFromPcm } from "@/lib/meetings/clip-speakers";

const silence = (seconds: number) => wavFromPcm(Buffer.alloc(seconds * 32_000));

const auto = {
	LanguageDetectionMode: "IDENTIFY_LANGUAGE" as const,
	LanguageOptions: ["zh-CN" as const, "en" as const],
};

describe("clipVocabularySettings", () => {
	it("lists the meeting's keywords, keeping Chinese ones out of English", () => {
		expect(
			clipVocabularySettings(auto, ["GraphRAG", "工单"], { "zh-CN": "v-zh" }),
		).toEqual([
			{ Language: "zh-CN", Phrases: [{ Text: "GraphRAG" }, { Text: "工单" }] },
			{ Language: "en", Phrases: [{ Text: "GraphRAG" }] },
		]);
	});

	it("falls back to the organization vocabulary per language", () => {
		expect(clipVocabularySettings(auto, ["工单"], { "en-US": "v-en" })).toEqual(
			[
				{ Language: "zh-CN", Phrases: [{ Text: "工单" }] },
				{ Language: "en", VocabularyName: "v-en" },
			],
		);
	});
});

describe("transcribeMeetingClip", () => {
	beforeEach(() => {
		send.mockReset();
		store.vocabularies = { "zh-CN": "cap-vocab-o-zh-CN" };
		store.corrections = [{ wrong: "公单", right: "工单" }];
	});

	it("sends the clip inline and returns corrected words without speakers", async () => {
		send.mockResolvedValue({
			TranscriptResponse: {
				Metadata: { LanguageCode: "zh-CN" },
				Results: {
					Items: [
						{
							Content: "公",
							StartTime: 0.1,
							EndTime: 0.3,
							SpeakerLabel: "spk_0",
						},
						{
							Content: "单",
							StartTime: 0.3,
							EndTime: 0.5,
							SpeakerLabel: "spk_0",
						},
						{
							Content: "好",
							StartTime: 0.5,
							EndTime: 0.7,
							SpeakerLabel: "spk_0",
						},
						{ Content: "。" },
					],
				},
			},
		});
		const wav = new Uint8Array(silence(1));
		const signal = new AbortController().signal;
		const result = await transcribeMeetingClip({
			wav,
			language: "auto",
			keywords: [],
			orgId: "o",
			signal,
		});

		expect(result).toEqual({
			text: "工单好。",
			language: "zh",
			words: [
				{ text: "工单", startMs: 100, endMs: 500, confidence: 1 },
				{ text: "好。", startMs: 500, endMs: 700, confidence: 1 },
			],
		});
		const [command, options] = send.mock.calls[0] ?? [];
		expect(command.input).toMatchObject({
			Media: { MediaBytes: wav },
			...auto,
			VocabularySettings: [
				{ Language: "zh-CN", VocabularyName: "cap-vocab-o-zh-CN" },
			],
		});
		expect(command.input.ShowSpeakerLabels).toBeUndefined();
		expect(options).toEqual({ abortSignal: signal });
	});

	it("returns no language for silence", async () => {
		send.mockResolvedValue({ TranscriptResponse: { Results: { Items: [] } } });
		const result = await transcribeMeetingClip({
			wav: new Uint8Array(silence(1)),
			language: "auto",
			keywords: [],
			orgId: null,
			signal: new AbortController().signal,
		});
		expect(result).toEqual({ text: "", language: null, words: [] });
	});
});

const store2 = vi.hoisted(() => ({
	saved: [] as { letter: string; pcm: Buffer }[][],
	samples: [] as { letter: string; pcm: Buffer }[],
}));
vi.mock("@/lib/meetings/clip-speaker-store", () => ({
	loadClipSpeakers: async () => ({ samples: store2.samples }),
	saveClipSpeakers: async (
		_user: string,
		_session: string,
		speakers: { samples: { letter: string; pcm: Buffer }[] },
	) => {
		store2.saved.push(speakers.samples);
	},
}));

describe("speakers across a meeting track", () => {
	const word = (
		content: string,
		start: number,
		end: number,
		label: string,
	) => ({
		Content: content,
		StartTime: start,
		EndTime: end,
		SpeakerLabel: label,
	});

	beforeEach(() => {
		send.mockReset();
		store.vocabularies = {};
		store.corrections = [];
		store2.saved = [];
		store2.samples = [];
	});

	it("letters the first clip's voices and keeps samples of them", async () => {
		send.mockResolvedValue({
			TranscriptResponse: {
				Results: {
					Items: [
						word("甲", 0, 3, "spk_0"),
						word("乙", 3.5, 7, "spk_1"),
						word("短", 7.2, 8, "spk_2"),
					],
				},
			},
		});
		const result = await transcribeMeetingClip({
			wav: new Uint8Array(silence(8)),
			language: "auto",
			keywords: [],
			orgId: null,
			signal: new AbortController().signal,
			speakers: { userId: "u", session: "doc:system" },
		});
		expect(result.words.map((w) => w.speaker)).toEqual(["A", "B", null]);
		expect(store2.saved[0]?.map((sample) => sample.letter)).toEqual(["A", "B"]);
		expect(store2.saved[0]?.[0]?.pcm.length).toBe(3 * 32_000);
	});

	it("gives a later clip's voice the letter of the sample it matches", async () => {
		store2.samples = [
			{ letter: "A", pcm: Buffer.alloc(2 * 32_000) },
			{ letter: "B", pcm: Buffer.alloc(2 * 32_000) },
		];
		// Composed: A 0-2, gap, B 3-5, gap, clip from 6 s.
		send.mockResolvedValue({
			TranscriptResponse: {
				Results: {
					Items: [
						word("a", 0.5, 1.5, "spk_3"),
						word("b", 3.5, 4.5, "spk_1"),
						word("还是乙", 6.2, 8, "spk_1"),
						{ Content: "。" },
						word("又是甲", 8.5, 10, "spk_3"),
					],
				},
			},
		});
		const result = await transcribeMeetingClip({
			wav: new Uint8Array(silence(4)),
			language: "auto",
			keywords: [],
			orgId: null,
			signal: new AbortController().signal,
			speakers: { userId: "u", session: "doc:system" },
		});
		expect(result.words).toEqual([
			expect.objectContaining({ text: "还是乙。", startMs: 200, speaker: "B" }),
			expect.objectContaining({ text: "又是甲", startMs: 2500, speaker: "A" }),
		]);
		expect(store2.saved).toEqual([]);
		const [command] = send.mock.calls[0] ?? [];
		expect(command.input.ShowSpeakerLabels).toBe(true);
		// 2 s + 1 s + 2 s + 1 s of samples ahead of the 4 s clip.
		expect(command.input.Media.MediaBytes.length).toBe(44 + 10 * 32_000);
	});
});

describe("language of a meeting's clips", () => {
	const words = (count: number) =>
		Array.from({ length: count }, (_, i) => ({
			Content: "字",
			StartTime: i * 0.4,
			EndTime: i * 0.4 + 0.3,
		}));
	const speech = () => {
		const pcm = Buffer.alloc(10 * 32_000);
		for (let i = 0; i < pcm.length; i += 2)
			pcm.writeInt16LE(i % 400 < 200 ? 3000 : -3000, i);
		return new Uint8Array(wavFromPcm(pcm));
	};
	const clip = (userId: string) =>
		transcribeMeetingClip({
			wav: speech(),
			language: "auto",
			keywords: [],
			orgId: null,
			signal: new AbortController().signal,
			userId,
		});

	beforeEach(() => {
		send.mockReset();
		store.vocabularies = {};
		store.corrections = [];
	});

	it("tries the other language when a clip comes back nearly empty", async () => {
		send
			.mockResolvedValueOnce({
				TranscriptResponse: {
					Metadata: { LanguageCode: "en-US" },
					Results: { Items: words(2) },
				},
			})
			.mockResolvedValueOnce({
				TranscriptResponse: {
					Metadata: { LanguageCode: "zh-CN" },
					Results: { Items: words(25) },
				},
			});
		const result = await clip("retry-user");
		expect(result.words).toHaveLength(25);
		expect(send.mock.calls.map(([command]) => command.input.Language)).toEqual([
			undefined,
			"zh-CN",
		]);
	});

	it("sends later clips in the language the user's clips settled on", async () => {
		send.mockResolvedValue({
			TranscriptResponse: {
				Metadata: { LanguageCode: "zh-CN" },
				Results: { Items: words(25) },
			},
		});
		await clip("settled-user");
		await clip("settled-user");
		const [first, second] = send.mock.calls.map(([command]) => command.input);
		expect(first.LanguageDetectionMode).toBe("IDENTIFY_LANGUAGE");
		expect(second.Language).toBe("zh-CN");
		expect(second.LanguageDetectionMode).toBeUndefined();
	});
});
