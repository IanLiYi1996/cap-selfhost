import { describe, expect, it } from "vitest";
import { matchVoices, pickWindows } from "@/lib/speakers/voices";

const cue = (start: number, end: number, text: string) => ({
	start,
	end,
	text,
});

describe("choosing what to listen to", () => {
	it("takes whole windows of one label's own speech", () => {
		expect(
			pickWindows([
				cue(0, 7, "Speaker A: 一"),
				cue(7.2, 13.5, "二"),
				cue(13.5, 15, "Speaker B: 三"),
			]),
		).toEqual({ A: [0.1, 3.1, 6.1, 9.1] });
	});

	it("does not listen through a pause", () => {
		const cues = [0, 10, 20, 30].map((start) =>
			cue(start, start + 4, "Speaker A: 一"),
		);
		expect(pickWindows(cues)).toEqual({ A: [0.1, 10.1, 20.1, 30.1] });
	});

	it("leaves out windows in which someone else also speaks", () => {
		const windows = pickWindows([
			cue(0, 20, "Speaker A: 一"),
			cue(4, 5, "Speaker B: 二"),
			cue(20, 24, "Speaker A: 三"),
		]);
		expect(windows).toEqual({ A: [0.1, 6.1, 9.1, 12.1, 15.1, 20.1] });
	});

	it("spreads at most 40 windows over the meeting", () => {
		const starts = pickWindows([cue(0, 600, "Speaker A: 一")]).A ?? [];
		expect(starts).toHaveLength(40);
		expect(starts[0]).toBe(0.1);
		expect(starts.at(-1)).toBe(594.1);
		expect(new Set(starts).size).toBe(40);
	});

	it("skips a label with under twelve seconds, and labels not asked for", () => {
		const cues = [
			cue(0, 20, "Speaker A: 一"),
			cue(20, 32, "Speaker B: 二"),
			cue(32, 50, "Speaker C: 三"),
		];
		expect(Object.keys(pickWindows(cues))).toEqual(["A", "C"]);
		expect(Object.keys(pickWindows(cues, ["B", "C"]))).toEqual(["C"]);
	});
});

describe("whose voice it is", () => {
	const angle = (cosine: number) => [cosine, Math.sqrt(1 - cosine ** 2)];
	const person = (name: string, ...samples: number[][]) => ({
		personId: name,
		name,
		aliases: [`${name} on screen`],
		samples,
	});
	const heard = [1, 0];

	it.each([
		["likely above the line", [person("甲", angle(0.66))], "likely"],
		["only maybe under it", [person("甲", angle(0.65))], "maybe"],
		["silent below the lower line", [person("甲", angle(0.54))], null],
		[
			"likely when clear of the next person",
			[person("乙", angle(0.6)), person("甲", angle(0.7))],
			"likely",
		],
		[
			"only maybe when the next person is close",
			[person("乙", angle(0.7)), person("甲", angle(0.74))],
			"maybe",
		],
	])("is %s", (_, people, level) => {
		expect(matchVoices({ A: heard }, people)).toEqual(
			level
				? [{ label: "A", name: "甲", aliases: ["甲 on screen"], level }]
				: [],
		);
	});

	it("can give one person two labels", () => {
		expect(
			matchVoices({ A: heard, B: heard }, [person("甲", heard)]).map(
				({ label }) => label,
			),
		).toEqual(["A", "B"]);
	});

	it("compares with the average of a person's samples", () => {
		const mirrored = [0.6, -0.8];
		expect(
			matchVoices({ A: heard }, [person("甲", [0.6, 0.8], mirrored)]),
		).toMatchObject([{ name: "甲", level: "likely" }]);
	});

	it("skips a stored voice of another size", () => {
		expect(matchVoices({ A: heard }, [person("甲", [1, 0, 0])])).toEqual([]);
		expect(
			matchVoices({ A: heard }, [person("甲", [1, 0, 0], heard)]),
		).toHaveLength(1);
	});
});
