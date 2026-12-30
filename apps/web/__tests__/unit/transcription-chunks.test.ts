import { describe, expect, it } from "vitest";
import { alignTimedChunks, type TimedItem } from "@/lib/transcription/chunks";
import { transcriptResultToEditResult } from "@/lib/transcription/words";

const item = (content: string, start: number, speaker: string): TimedItem => ({
	content,
	start,
	end: start + 1,
	punctuation: false,
	speaker,
});

describe("alignTimedChunks", () => {
	it("keeps one label for a speaker across chunks and drops the overlap once", () => {
		const aligned = alignTimedChunks(
			[
				{
					startSeconds: 0,
					languageCode: "zh",
					items: [item("a", 10, "x"), item("b", 130, "y")],
				},
				{
					startSeconds: 120,
					languageCode: "zh",
					items: [item("b", 130, "q"), item("c", 200, "q")],
				},
			],
			60,
		);
		expect(aligned.items.map((i) => i.content)).toEqual(["a", "b", "c"]);
		expect(aligned.items[2]?.speaker).toBe(aligned.items[1]?.speaker);
		expect(aligned.items[0]?.speaker).not.toBe(aligned.items[1]?.speaker);
	});
});

describe("transcriptResultToEditResult", () => {
	it("keeps the model name as reported", () => {
		expect(
			transcriptResultToEditResult({
				language: "zh",
				model: "qwen3-asr",
				durationSeconds: 1,
				words: [],
			}).speech_model_used,
		).toBe("qwen3-asr");
	});
});
