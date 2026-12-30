import { describe, expect, it } from "vitest";
import {
	createEditTranscript,
	editTranscriptWordsToCaptionVtt,
} from "@/lib/edit-transcript";
import {
	joinCharacters,
	NoSpokenAudioError,
	normalizeServiceResponse,
	normalizeVoiceGatewayTranscript,
} from "@/lib/transcription/normalize";
import { transcriptResultToEditResult } from "@/lib/transcription/words";

const texts = (raw: unknown) =>
	normalizeServiceResponse(raw, "m").words.map((word) => word.text);

describe("normalizeServiceResponse", () => {
	it("puts segment punctuation back on the words", () => {
		const result = normalizeServiceResponse(
			{
				language: "chinese",
				duration: 2,
				text: "今天發布。好的。",
				segments: [
					{ start: 0, end: 1, text: "今天發布。" },
					{ start: 1, end: 2, text: "好的。" },
				],
				words: [
					{ word: "今天", start: 0, end: 0.4, speaker: "S1" },
					{ word: "發布", start: 0.4, end: 1, speaker: "S1" },
					{ word: "好的", start: 1, end: 2, speaker: "S2" },
				],
			},
			"m",
		);
		expect(result.words.map((w) => w.text)).toEqual([
			"今天",
			"发布。",
			"好的。",
		]);
		expect(result.words.map((w) => w.speaker)).toEqual(["A", "A", "B"]);
		expect(result.language).toBe("zh");
		expect(result.model).toBe("m");
		expect(result.durationSeconds).toBe(2);
	});

	it("does not repeat punctuation the words already have", () => {
		expect(
			texts({
				language: "en",
				text: "Hello, world.",
				segments: [{ start: 0, end: 2, text: " Hello, world." }],
				words: [
					{ word: "Hello,", start: 0, end: 1 },
					{ word: "world", start: 1, end: 2 },
				],
			}),
		).toEqual(["Hello,", "world."]);
	});

	it("puts opening marks on the word they open", () => {
		expect(
			texts({
				language: "zh",
				text: "他说：《诗经》",
				segments: [{ start: 0, end: 2, text: "他说：《诗经》" }],
				words: [
					{ word: "他说", start: 0, end: 1 },
					{ word: "诗经", start: 1, end: 2 },
				],
			}),
		).toEqual(["他说：", "《诗经》"]);
	});

	it("leaves words alone where a segment does not match, and resumes after it", () => {
		expect(
			texts({
				language: "en",
				text: "one two. Three four.",
				segments: [
					{ start: 0, end: 2, text: "One too." },
					{ start: 2, end: 4, text: "Three four." },
				],
				words: [
					{ word: "one", start: 0, end: 1 },
					{ word: "two", start: 1, end: 2 },
					{ word: "three", start: 2, end: 3 },
					{ word: "four", start: 3, end: 4 },
				],
			}),
		).toEqual(["one", "two", "three", "four."]);
	});

	it("joins words that are only punctuation to the word before", () => {
		expect(
			texts({
				language: "en",
				text: "Yes.",
				words: [
					{ word: "Yes", start: 0, end: 1 },
					{ word: ".", start: 1, end: 1 },
				],
			}),
		).toEqual(["Yes."]);
	});

	it("estimates word times inside a segment", () => {
		const result = normalizeServiceResponse(
			{
				language: "zh",
				duration: 4,
				text: "你好世界",
				segments: [{ start: 0, end: 4, text: "你好世界" }],
			},
			"m",
		);
		expect(result.words.map((w) => [w.text, w.start, w.end])).toEqual([
			["你", 0, 1],
			["好", 1, 2],
			["世", 2, 3],
			["界", 3, 4],
		]);
	});

	it("gives punctuation no time of its own and splits English at spaces", () => {
		const result = normalizeServiceResponse(
			{
				language: "en",
				text: "Hi, you.",
				segments: [{ start: 0, end: 5, text: "Hi, you." }],
			},
			"m",
		);
		expect(result.words.map((w) => [w.text, w.start, w.end])).toEqual([
			["Hi,", 0, 2],
			["you.", 2, 5],
		]);
	});

	it("splits mixed Chinese and English", () => {
		expect(
			texts({
				language: "zh",
				text: "用Agent 做。",
				segments: [{ start: 0, end: 7, text: "用Agent 做。" }],
			}),
		).toEqual(["用", "Agent", "做。"]);
	});

	it("refuses text without timestamps", () => {
		expect(() =>
			normalizeServiceResponse({ language: "zh", text: "你好" }, "m"),
		).toThrow("The service returned no timestamps");
	});

	it("reports silence", () => {
		const silent = { language: "zh", text: "", words: [], segments: [] };
		expect(() => normalizeServiceResponse(silent, "m")).toThrow(
			NoSpokenAudioError,
		);
		expect(() => normalizeServiceResponse(silent, "m")).toThrow(
			/no spoken audio/,
		);
	});

	it("refuses a body that is not a transcript", () => {
		for (const raw of [null, "text", [], { error: "x" }]) {
			expect(() => normalizeServiceResponse(raw, "m")).toThrow(
				"The service did not return a transcript",
			);
		}
	});

	it("drops words with broken times and fails when all are broken", () => {
		const good = { word: "a", start: 0, end: 1 };
		const bad = [
			{ word: "b", start: 2, end: 1 },
			{ word: "c", start: Number.NaN, end: 1 },
			{ word: "d", start: "1", end: 2 },
			{ word: "e", start: -1, end: 2 },
		];
		expect(
			texts({ language: "en", text: "a b c", words: [good, ...bad] }),
		).toEqual(["a"]);
		expect(() =>
			normalizeServiceResponse(
				{ language: "en", text: "b c", words: bad },
				"m",
			),
		).toThrow("The service returned no usable word times");
	});

	it.each([
		["chinese", "zh"],
		["English", "en"],
		["zh", "zh"],
		["zh-CN", "zh"],
		["xx-unknown", null],
		["", null],
		[undefined, null],
	])("reads the language %s as %s", (language, expected) => {
		expect(
			normalizeServiceResponse(
				{ language, text: "a", words: [{ word: "a", start: 0, end: 1 }] },
				"m",
			).language,
		).toBe(expected);
	});

	it("only converts Chinese to Simplified", () => {
		const words = [{ word: "發見", start: 0, end: 1 }];
		expect(texts({ language: "ja", text: "發見", words })).toEqual(["發見"]);
		expect(texts({ language: "zh", text: "發見", words })).toEqual(["发见"]);
	});
});

describe("Chinese that arrives character by character", () => {
	const joinedTexts = (raw: unknown) =>
		joinCharacters(normalizeServiceResponse(raw, "m").words).map(
			(word) => word.text,
		);
	const characters = (text: string, step = 0.2) =>
		[...text].map((word, i) => ({
			word,
			start: i * step,
			end: (i + 1) * step,
		}));

	it("breaks captions between words, not inside them", () => {
		const result = normalizeVoiceGatewayTranscript({
			asrMode: "lambda",
			transcript: [
				{
					start: 0,
					end: 4.5,
					text: "大家好，今天我们用五分钟过一下新版本的发布计划。",
					speaker: "S1",
				},
			],
		});
		const joined = joinCharacters(result.words);
		const words = joined.map((word) => word.text);
		expect(words.join("")).toBe(
			"大家好，今天我们用五分钟过一下新版本的发布计划。",
		);
		expect(words).toEqual(
			expect.arrayContaining(["今天", "我们", "版本", "发布", "计划。"]),
		);
		expect(joined[0]?.start).toBe(0);
		expect(joined.at(-1)?.end).toBeCloseTo(4.5);
		for (const [i, word] of joined.entries()) {
			const next = joined[i + 1];
			if (next) expect(next.start).toBeCloseTo(word.end);
		}
	});

	it("joins measured characters and keeps their outer times", () => {
		const result = normalizeServiceResponse(
			{ language: "zh", text: "今天发布", words: characters("今天发布") },
			"m",
		);
		expect(
			joinCharacters(result.words).map(({ text, start, end }) => [
				text,
				Number(start.toFixed(2)),
				Number(end.toFixed(2)),
			]),
		).toEqual([
			["今天", 0, 0.4],
			["发布", 0.4, 0.8],
		]);
	});

	it("does not join across a speaker, a pause or punctuation", () => {
		const [first, second] = characters("今天");
		const joined = (a: object, b: object) =>
			joinedTexts({ language: "zh", text: "今天", words: [a, b] });
		expect(
			joined({ ...first, speaker: "1" }, { ...second, speaker: "2" }),
		).toEqual(["今", "天"]);
		expect(joined({ ...first }, { ...second, start: 1, end: 1.2 })).toEqual([
			"今",
			"天",
		]);
		expect(joined({ ...first, word: "今，" }, { ...second })).toEqual([
			"今，",
			"天",
		]);
	});

	it("does not join characters that go back in time", () => {
		const word = { confidence: null, speaker: null };
		expect(
			joinCharacters([
				{ ...word, text: "今", start: 10, end: 10.2 },
				{ ...word, text: "天", start: 3, end: 3.2 },
			]).map(({ text }) => text),
		).toEqual(["今", "天"]);
	});

	it("leaves words the service already formed alone", () => {
		expect(
			joinedTexts({
				language: "zh",
				text: "发布计划 agent",
				words: [
					{ word: "发布计划", start: 0, end: 1 },
					{ word: "agent", start: 1, end: 2 },
				],
			}),
		).toEqual(["发布计划", "agent"]);
	});
});

describe("text that must not go missing", () => {
	it("keeps zero-length words in the captions", () => {
		const result = normalizeServiceResponse(
			{
				language: "en",
				text: "We do not agree.",
				words: [
					{ word: "We", start: 0, end: 0.4 },
					{ word: "do", start: 0.4, end: 0.8 },
					{ word: "not", start: 0.8, end: 0.8 },
					{ word: "agree.", start: 0.8, end: 1.2 },
				],
			},
			"m",
		);
		const { words } = createEditTranscript(
			transcriptResultToEditResult(result),
			2000,
		);
		expect(editTranscriptWordsToCaptionVtt(words)).toContain(
			"We do not agree.",
		);
	});

	it("estimates the words of a segment that came without any", () => {
		const result = normalizeServiceResponse(
			{
				language: "en",
				text: "One. Two three.",
				segments: [
					{ start: 0, end: 1, text: "One." },
					{ start: 1, end: 3, text: "Two three." },
					{ start: 3, end: 4, text: "Four." },
				],
				words: [
					{ word: "One", start: 0, end: 0.9 },
					{ word: "Four", start: 3.1, end: 4 },
				],
			},
			"m",
		);
		expect(result.words.map((word) => word.text)).toEqual([
			"One.",
			"Two",
			"three.",
			"Four.",
		]);
	});

	it("does not take a Japanese recording for Chinese by its first segment", () => {
		expect(
			texts({
				text: "東京 会議です",
				segments: [
					{ start: 0, end: 1, text: "東京" },
					{ start: 1, end: 2, text: "会議です" },
				],
			}).join(""),
		).toBe("東京会議です");
	});
});

describe("normalizeVoiceGatewayTranscript", () => {
	it("gives every word its segment's speaker", () => {
		const result = normalizeVoiceGatewayTranscript({
			asrMode: "lambda",
			language: "zh",
			transcript: [
				{ speaker: "SPEAKER_0", start: 15.2, end: 18.7, text: "周五之前。" },
				{ speaker: "", start: 19, end: 20, text: "好" },
			],
		});
		expect(result.words.map((w) => [w.text, w.speaker])).toEqual([
			["周", "A"],
			["五", "A"],
			["之", "A"],
			["前。", "A"],
			["好", null],
		]);
		expect(result.words[0]?.start).toBe(15.2);
		expect(result.model).toBe("voice-gateway-lambda");
		expect(result.durationSeconds).toBe(20);
	});

	it("reports silence, and refuses a body without a transcript", () => {
		expect(() => normalizeVoiceGatewayTranscript({ transcript: [] })).toThrow(
			NoSpokenAudioError,
		);
		expect(() => normalizeVoiceGatewayTranscript({})).toThrow(
			"Voice Gateway did not return a transcript",
		);
	});
});
