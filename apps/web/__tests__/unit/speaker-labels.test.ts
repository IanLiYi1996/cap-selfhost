import { describe, expect, it } from "vitest";
import {
	labelSpans,
	matchLabels,
	nameSpeakers,
	parseSpeakerName,
	replaceLabelsInText,
	restoreSpeakerLabels,
	spansFromWords,
	updateNamesInText,
} from "@/lib/speakers/labels";
import { parseVttCues } from "@/lib/video-qa/transcript";

describe("speaker labels", () => {
	const VTT = `WEBVTT

1
00:00:00.000 --> 00:00:02.000
Speaker A: 大家好

2
00:00:02.000 --> 00:00:03.000
今天说 Speaker B: 的事

3
00:00:03.000 --> 00:00:05.000
Speaker B: 好的
`;

	it("only names the label that opens a cue", () => {
		const named = nameSpeakers(VTT, { A: "张三", B: "李四" });
		expect(named).toContain("\n张三: 大家好");
		expect(named).toContain("\n今天说 Speaker B: 的事");
		expect(named).toContain("\n李四: 好的");
		expect(nameSpeakers(VTT, {})).toBe(VTT);
	});
	it("does not take A for AB", () =>
		expect(nameSpeakers("Speaker S27: x", { S2: "张三" })).toBe(
			"Speaker S27: x",
		));
	it("puts labels back, even when two labels share a name", () => {
		const names = { A: "张三", B: "张三" };
		const edited = nameSpeakers(VTT, names).replace("好的", "好的好的");
		expect(restoreSpeakerLabels(edited, VTT, names)).toBe(
			VTT.replace("好的", "好的好的"),
		);
	});
	it("recognises a line by its time however the time is written", () => {
		const names = { A: "张三", B: "张三" };
		const edited = nameSpeakers(VTT, names).replaceAll("00:00:0", "00:0");
		expect(restoreSpeakerLabels(edited, VTT, names)).toContain(
			"\nSpeaker B: 好的",
		);
	});
	it("carries a label until the next one", () =>
		expect(labelSpans(parseVttCues(VTT))).toEqual([
			{ label: "A", start: 0, end: 3 },
			{ label: "B", start: 3, end: 5 },
		]));
	it("follows a person whose letter changed, and drops an unclear one", () => {
		const s = (label: string, start: number, end: number) => ({
			label,
			start,
			end,
		});
		expect(
			matchLabels(
				[s("A", 0, 10), s("B", 10, 20)],
				[s("B", 0, 10), s("A", 10, 20)],
			),
		).toEqual({ A: "B", B: "A" });
		expect(matchLabels([s("A", 0, 10)], [s("A", 0, 6), s("B", 6, 10)])).toEqual(
			{},
		);
	});
	it("replaces labels in prose", () =>
		expect(
			replaceLabelsInText("Speaker A：同意。Speaker AB 不变", { A: "张三" }),
		).toBe("张三：同意。Speaker AB 不变"));
	it.each([
		"",
		"  ",
		"a\nb",
		"张三:",
		"张三：",
		"<b>",
		"Speaker C",
		"x".repeat(81),
	])("refuses %j as a name", (name) =>
		expect(parseSpeakerName(name)).toBeNull(),
	);
	it("changes a name in prose, whole and only where it is clear", () => {
		expect(
			updateNamesInText(
				"张三负责，Speaker B 同意",
				{ A: "张三" },
				{ A: "李四" },
			),
		).toBe("李四负责，Speaker B 同意");
		expect(updateNamesInText("张三负责", { A: "张三" }, {})).toBe(
			"Speaker A负责",
		);
		expect(updateNamesInText("Ann and Anna", { A: "Ann" }, { A: "Bo" })).toBe(
			"Bo and Anna",
		);
		expect(
			updateNamesInText("张三负责", { A: "张三", B: "张三" }, { B: "张三" }),
		).toBe("张三负责");
		expect(
			updateNamesInText(
				"张三丰负责",
				{ A: "张三", B: "张三丰" },
				{ A: "李四", B: "张三丰" },
			),
		).toBe("张三丰负责");
		expect(
			updateNamesInText("甲问乙", { A: "甲", B: "乙" }, { A: "乙", B: "甲" }),
		).toBe("乙问甲");
		expect(updateNamesInText("Speaker A：好", {}, { A: "张三" })).toBe(
			"张三：好",
		);
	});

	it("trims a name", () =>
		expect(parseSpeakerName(" Zhang,  San ")).toBe("Zhang, San"));

	it("gives a moved line to the nearest line of the same name", () => {
		const names = { A: "张三", B: "张三" };
		const moved = nameSpeakers(VTT, names).replace(
			"00:00:03.000 -->",
			"00:00:03.100 -->",
		);
		const restored = restoreSpeakerLabels(moved, VTT, names);
		expect(restored).toContain("\nSpeaker B: 好的");
		expect(restored).not.toContain("张三");
	});

	it("does not take a spoken name for a label", () => {
		const raw = VTT.replace("今天说 Speaker B: 的事", "李四: 他这样说");
		const names = { A: "张三", B: "李四" };
		expect(restoreSpeakerLabels(nameSpeakers(raw, names), raw, names)).toBe(
			raw,
		);
	});

	it("makes spans from words", () =>
		expect(
			spansFromWords([
				{ speaker: "A", startMs: 0, endMs: 500 },
				{ speaker: "A", startMs: 600, endMs: 1000 },
				{ speaker: null, startMs: 1000, endMs: 1200 },
				{ speaker: "B", startMs: 1200, endMs: 2000 },
			]),
		).toEqual([
			{ label: "A", start: 0, end: 1 },
			{ label: "B", start: 1.2, end: 2 },
		]));
});
