import { describe, expect, it } from "vitest";
import {
	applyCorrections,
	parseCorrections,
} from "@/lib/transcript-corrections";
import type { TranscriptWord } from "@/lib/transcription/words";

const words = (...texts: string[]): TranscriptWord[] =>
	texts.map((text, index) => ({
		text,
		start: index,
		end: index + 0.5,
		confidence: null,
		speaker: index < 2 ? "A" : "B",
	}));
const texts = (result: TranscriptWord[]) => result.map((word) => word.text);

describe("parseCorrections", () => {
	it("reads wrong -> right lines and reports bad ones", () => {
		const { rules, problems } = parseCorrections(
			"# comment\n公单 -> 工单\nGraph Rag => GraphRAG\n派单→ 派单\n只有一边 ->\nfoo\n公单 -> 功单",
		);
		expect(rules).toEqual([
			{ wrong: "公单", right: "工单" },
			{ wrong: "Graph Rag", right: "GraphRAG" },
		]);
		expect(problems.map((problem) => problem.line)).toEqual([5, 6, 7]);
	});
});

describe("applyCorrections", () => {
	const rules = parseCorrections(
		"公单 -> 工单\ngraph rag -> GraphRAG\napp -> App\n派单系统 -> 派单平台\n派单 -> 派工",
	).rules;

	it("fixes text inside one word and across several", () => {
		const result = applyCorrections(words("这个", "公", "单子", "好"), rules);
		expect(texts(result)).toEqual(["这个", "工单子", "好"]);
		expect(result[1]).toMatchObject({ start: 1, end: 2.5, speaker: "A" });
	});

	it("matches Latin text case-insensitively across the joining space", () => {
		expect(
			texts(applyCorrections(words("用", "Graph", "RAG", "做"), rules)),
		).toEqual(["用", "GraphRAG", "做"]);
	});

	it("leaves Latin text inside a longer word alone", () => {
		expect(texts(applyCorrections(words("apple", "app"), rules))).toEqual([
			"apple",
			"App",
		]);
	});

	it("prefers the longest rule at a position", () => {
		expect(texts(applyCorrections(words("派单", "系统"), rules))).toEqual([
			"派单平台",
		]);
		expect(texts(applyCorrections(words("派单", "了"), rules))).toEqual([
			"派工",
			"了",
		]);
	});

	it("returns the words untouched without rules", () => {
		const input = words("公", "单");
		expect(applyCorrections(input, [])).toBe(input);
	});
});
