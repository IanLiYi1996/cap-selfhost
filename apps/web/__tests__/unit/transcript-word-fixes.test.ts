import { beforeEach, describe, expect, it, vi } from "vitest";

const ai = vi.hoisted(() => ({
	answers: [] as string[],
	prompts: [] as string[],
}));

vi.mock("@/lib/ai/provider", () => ({ isAiConfigured: () => true }));
vi.mock("@/lib/ai/run", () => ({
	runWithAiProviders: async (
		_role: string,
		run: (selection: { model: () => string }) => Promise<unknown>,
	) => run({ model: () => "model" }),
}));
vi.mock("ai", () => ({
	generateText: async ({ prompt }: { prompt: string }) => {
		ai.prompts.push(prompt);
		return { text: ai.answers.shift() ?? '{"fixes": []}' };
	},
}));

import {
	acceptFix,
	fixMisheardWords,
	parseProposals,
	pinyinSimilarity,
	transcriptLines,
} from "@/lib/transcript-word-fixes";
import type { TranscriptWord } from "@/lib/transcription/words";

const words = (...texts: string[]): TranscriptWord[] =>
	texts.map((text, i) => ({
		text,
		start: i,
		end: i + 0.5,
		confidence: null,
		speaker: "A",
	}));

describe("pinyin gate", () => {
	it("scores how alike two strings sound", () => {
		expect(pinyinSimilarity("公单", "工单")).toBe(1);
		expect(pinyinSimilarity("章威", "张伟")).toBe(1);
		expect(pinyinSimilarity("陈金", "陈京")).toBeGreaterThanOrEqual(0.75);
		expect(pinyinSimilarity("苹果", "香蕉")).toBeLessThan(0.5);
		expect(pinyinSimilarity("工单", "工单系统")).toBe(0);
	});

	it("accepts fixes of what was heard and drops changes of meaning", () => {
		expect(acceptFix("这个公单要处理", "公单", "工单", 0.9)).toBe(true);
		expect(acceptFix("下周三上线", "下周三", "下周五", 0.95)).toBe(false);
		expect(acceptFix("这个公单要处理", "公单", "工单", 0.5)).toBe(false);
		expect(acceptFix("这个公单要处理", "订单", "工单", 0.9)).toBe(false);
		expect(acceptFix("we use open eye", "open eye", "OpenAI", 0.9)).toBe(false);
		expect(acceptFix("call Kevn later", "Kevn", "Kevin", 0.9)).toBe(true);
		expect(acceptFix("call Kevn later", "Kevn", "Kevin", 0.7)).toBe(false);
	});

	it("trusts the organization's glossary a little further", () => {
		const glossary = new Set(["工程师", "agent"]);
		expect(acceptFix("对工商师来讲", "工商师", "工程师", 0.85)).toBe(false);
		expect(acceptFix("对工商师来讲", "工商师", "工程师", 0.85, glossary)).toBe(
			true,
		);
		expect(acceptFix("工单雕琢A级", "A级", "Agent", 0.85, glossary)).toBe(true);
		expect(acceptFix("工单雕琢A级", "A级", "Agent", 0.6, glossary)).toBe(false);
		expect(acceptFix("下周三上线", "下周三", "工程师", 0.9, glossary)).toBe(
			false,
		);
	});
});

describe("transcriptLines", () => {
	it("breaks at sentence ends and speaker changes", () => {
		const list = words("你好", "。", "我们", "开始");
		list[3] = { ...list[3], speaker: "B" } as TranscriptWord;
		expect(transcriptLines(list).map((line) => line.text)).toEqual([
			"你好。",
			"我们",
			"开始",
		]);
	});
});

describe("fixMisheardWords", () => {
	beforeEach(() => {
		ai.answers = [];
		ai.prompts = [];
	});

	it("applies accepted fixes within their own line only", async () => {
		ai.answers.push(
			JSON.stringify({
				fixes: [
					{ line: "L1", from: "公单", to: "工单", confidence: 0.9 },
					{ line: "L2", from: "下周三", to: "下周五", confidence: 0.99 },
				],
			}),
		);
		const result = await fixMisheardWords(
			words("这个", "公单", "。", "公单", "下周三", "。"),
			{ title: "评审", glossary: ["工单"] },
		);
		expect(result.words.map((w) => w.text)).toEqual([
			"这个",
			"工单",
			"。",
			"公单",
			"下周三",
			"。",
		]);
		expect(result.fixes).toBe(1);
		expect(ai.prompts[0]).toContain("L1 这个公单。");
		expect(ai.prompts[0]).toContain("工单");
	});

	it("keeps the words when the model's answer is unusable", async () => {
		ai.answers.push("I cannot help with that");
		const input = words("公单", "。");
		expect(await fixMisheardWords(input, { title: "", glossary: [] })).toEqual({
			words: input,
			fixes: 0,
		});
	});

	it("reads the first JSON object when the model adds more after it", () => {
		expect(
			parseProposals(
				'{"fixes":[{"line":"L1","from":"a","to":"b","confidence":0.7}]}\n\nNote: {also} this',
			),
		).toHaveLength(1);
	});

	it("loses only the lines of a batch whose answer is unusable", async () => {
		ai.answers.push(
			"garbage",
			JSON.stringify({
				fixes: [{ line: "L61", from: "公单", to: "工单", confidence: 0.9 }],
			}),
		);
		const many = words(
			...Array.from({ length: 61 }, (_, i) => (i === 60 ? "公单" : "好。")),
		);
		const result = await fixMisheardWords(many, { title: "", glossary: [] });
		expect(result.fixes).toBe(1);
		expect(result.words.at(-1)?.text).toBe("工单");
	});

	it("reads proposals with or without the L prefix", () => {
		expect(
			parseProposals(
				'ok {"fixes":[{"line":"3","from":"a","to":"b","confidence":0.7}]}',
			),
		).toEqual([{ line: 3, from: "a", to: "b", confidence: 0.7 }]);
	});
});
