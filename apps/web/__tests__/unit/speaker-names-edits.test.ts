import type { VideoEditSpec } from "@cap/database/types";
import { describe, expect, it } from "vitest";
import {
	createEditTranscript,
	type EditTranscript,
	editTranscriptWordsToCaptionVtt,
	remapEditTranscriptThroughSpec,
} from "@/lib/edit-transcript";
import { labelsAfterEdit } from "@/lib/speakers/edits";

const words = (speakers: string) =>
	createEditTranscript(
		{
			words: [...speakers].map((speaker, i) => ({
				text: `w${i}`,
				start: i * 1000,
				end: (i + 1) * 1000,
				confidence: 1,
				speaker,
			})),
		} as never,
		speakers.length * 1000,
	);
const captions = (transcript: EditTranscript) =>
	editTranscriptWordsToCaptionVtt(transcript.words);
const spec = (
	sourceDuration: number,
	...keep: [number, number][]
): VideoEditSpec => ({
	version: 1,
	sourceDuration,
	keepRanges: keep.map(([start, end]) => ({ start, end })),
});
const whole = spec(10, [0, 10]);

describe("labels after an edit", () => {
	it("follow the person when another pass used other letters", () => {
		expect(
			labelsAfterEdit(
				captions(words("AAAAABBBBB")),
				words("BBBBBAAAAA"),
				whole,
			),
		).toEqual({ A: "B", B: "A" });
	});

	it("are left out when the passes disagree", () => {
		expect(
			labelsAfterEdit(
				captions(words("AAAAAAAAAA")),
				words("AAAAAABBBB"),
				whole,
			),
		).toEqual({});
	});

	it("compare a second edit on the timeline of the first", () => {
		const original = words("AAAAABBBBB");
		const first = spec(10, [3, 10]);
		expect(
			labelsAfterEdit(
				captions(remapEditTranscriptThroughSpec(original, first)),
				original,
				first,
			),
		).toEqual({ A: "A", B: "B" });
	});

	it("are unknown without the old captions", () => {
		expect(labelsAfterEdit(null, words("AB"), spec(2, [0, 2]))).toEqual({});
	});
});
