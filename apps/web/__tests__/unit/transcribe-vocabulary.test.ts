import { describe, expect, it } from "vitest";
import {
	transcribeLanguageSettings,
	vocabularyJobSettings,
} from "@/lib/aws-transcribe";
import {
	parseVocabulary,
	streamingVocabularyNames,
	termsForLanguage,
	vocabularyFile,
	vocabularyName,
} from "@/lib/transcribe-vocabulary";

describe("parseVocabulary", () => {
	it("turns lines into Transcribe phrases", () => {
		const { terms, problems } = parseVocabulary(
			"GraphRAG\n\n# comment\n派单\nRAG 系统 -> RAG系统\nC-plus-plus => C++\n五-G → 5G\ngraphrag\n",
		);
		expect(problems).toEqual([]);
		expect(terms).toEqual([
			{ phrase: "GraphRAG", displayAs: null },
			{ phrase: "派单", displayAs: null },
			{ phrase: "RAG-系统", displayAs: "RAG系统" },
			{ phrase: "C-plus-plus", displayAs: "C++" },
			{ phrase: "五-G", displayAs: "5G" },
		]);
	});

	it("explains lines Transcribe would reject", () => {
		const { problems } = parseVocabulary("GPT-4\nC++\nfoo ->\na -> b -> c\n-x");
		expect(problems.map((problem) => problem.line)).toEqual([1, 2, 3, 4, 5]);
		expect(problems[0]?.error).toContain("numbers");
	});
});

describe("vocabulary files", () => {
	const { terms } = parseVocabulary(
		"GraphRAG\n派单\nAgent -> 智能体\nDynamo-D.B. -> DynamoDB",
	);

	it("keeps Chinese terms out of other languages", () => {
		expect(termsForLanguage(terms, "zh-CN")).toHaveLength(4);
		expect(termsForLanguage(terms, "en-US").map((term) => term.phrase)).toEqual(
			["GraphRAG", "Dynamo-D.B."],
		);
	});

	it("writes the table format", () => {
		expect(vocabularyFile(termsForLanguage(terms, "en-US"))).toBe(
			"Phrase\tSoundsLike\tIPA\tDisplayAs\nGraphRAG\t\t\t\nDynamo-D.B.\t\t\tDynamoDB\n",
		);
		expect(vocabularyName("abc123", "zh-CN")).toBe("cap-vocab-abc123-zh-CN");
	});
});

describe("vocabularyJobSettings", () => {
	it("names one vocabulary per identified language", () => {
		const settings = transcribeLanguageSettings("zh", "zh-CN,en-US");
		expect(
			vocabularyJobSettings(settings, { "zh-CN": "cap-vocab-o-zh-CN" }),
		).toEqual({
			LanguageIdSettings: { "zh-CN": { VocabularyName: "cap-vocab-o-zh-CN" } },
		});
		expect(vocabularyJobSettings(settings, {})).toEqual({});
	});

	it("uses the job setting for a single language", () => {
		expect(
			vocabularyJobSettings({ LanguageCode: "en-US" }, { "en-US": "v" }),
		).toEqual({ Settings: { VocabularyName: "v" } });
	});
});

describe("streamingVocabularyNames", () => {
	it("sends vocabularies only when every candidate language has one", () => {
		expect(
			streamingVocabularyNames(["zh-CN", "en-US"], {
				"zh-CN": "z",
				"en-US": "e",
			}),
		).toEqual(["z", "e"]);
		expect(
			streamingVocabularyNames(["zh-CN", "en-US"], { "zh-CN": "z" }),
		).toEqual([]);
		expect(streamingVocabularyNames(["zh-CN"], { "zh-CN": "z" })).toEqual([
			"z",
		]);
	});
});
