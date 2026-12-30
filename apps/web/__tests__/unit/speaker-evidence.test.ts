import { describe, expect, it } from "vitest";
import {
	combineEvidence,
	parseContext,
	parseHighlights,
	pickSpeakerFrames,
} from "@/lib/speakers/evidence";
import type { LabelSpan } from "@/lib/speakers/labels";

const every = (seconds: number, until: number) =>
	Array.from({ length: Math.floor(until / seconds) + 1 }, (_, i) => ({
		t: i * seconds,
		key: `f${i * seconds}`,
		keyframe: false,
	}));
const span = (label: string, start: number, end: number): LabelSpan => ({
	label,
	start,
	end,
});

describe("choosing frames", () => {
	it("takes only moments when one label speaks, spread over the meeting", () => {
		const picked = pickSpeakerFrames(
			[span("A", 0, 95), span("B", 95, 195), span("A", 195, 300)],
			every(10, 300),
		);
		// 90 and 200 are clear of the changes at 95 and 195 by more than a second.
		expect(picked.filter(({ label }) => label === "A").length).toBe(6);
		expect(picked.filter(({ label }) => label === "B").length).toBe(6);
		expect(picked.map(({ t }) => t)).toEqual(
			picked.map(({ t }) => t).toSorted((a, b) => a - b),
		);
		const a = picked.filter(({ label }) => label === "A").map(({ t }) => t);
		expect(a[0]).toBeLessThan(20);
		expect(a.at(-1)).toBeGreaterThan(280);
	});

	it("skips frames within a second of someone else", () =>
		expect(
			pickSpeakerFrames(
				[span("A", 0, 10.5), span("B", 10.5, 19.5), span("A", 19.5, 30)],
				every(10, 30),
			).map(({ t }) => t),
		).not.toContain(10));

	it("stays within the limit and prefers those who speak most", () => {
		const labels = [..."ABCDEFGHIJKLMNOP"];
		const spans = labels.map((label, i) => {
			const start = i * 200;
			return span(label, start, start + 190 - i * 5);
		});
		const picked = pickSpeakerFrames(spans, every(10, 3200));
		expect(picked.length).toBeLessThanOrEqual(40);
		expect(picked.filter(({ label }) => label === "A")).toHaveLength(3);
		expect(picked.some(({ label }) => label === "P")).toBe(false);
	});

	it("has none without frames", () =>
		expect(pickSpeakerFrames([span("A", 0, 9)], [])).toEqual([]));
});

type Marks = [label: string, ...marked: string[]][];
const combine = (
	marks: Marks,
	hints: { label: string; name: string; at: number }[] = [],
	rooms: string[] = [],
) =>
	combineEvidence({
		frames: marks.map(([label], i) => ({ label, t: i })),
		marked: marks.map(([, ...names]) => names),
		hints,
		rooms,
		labels: ["A", "B", "C", "D", "E"],
		voices: [],
		participants: [],
	});
const times = <T>(count: number, value: T): T[] => Array(count).fill(value);
const others: Marks = [["A", "甲"]];

describe("suggestions", () => {
	it("name whoever the app marks while a label speaks", () => {
		const [, b] = combine([
			...times<Marks[number]>(6, ["A", "甲"]),
			...times<Marks[number]>(4, ["B", "乙"]),
			...times<Marks[number]>(2, ["B", "乙", "甲"]),
		]);
		expect(b).toEqual({
			label: "B",
			level: "likely",
			candidates: ["乙"],
			evidence: [6, 7, 8, 9, 10, 11].map((at) => ({ kind: "screen", at })),
		});
	});

	it("are unsure from one frame", () =>
		expect(combine([...others, ["C", "丙"]])).toContainEqual(
			expect.objectContaining({ label: "C", level: "maybe" }),
		));

	it("say nothing about a label that is mostly unmarked", () =>
		expect(
			combine([
				...others,
				["E"],
				["E"],
				["E"],
				["E"],
				["E", "甲"],
				["E", "丙"],
			]).some(({ label }) => label === "E"),
		).toBe(false));

	// Without another speaker to compare with, the reader takes the speaking
	// mark for the recorder's own tile.
	it("are unsure when only one label has frames", () =>
		expect(combine(times<Marks[number]>(6, ["A", "甲"]))).toEqual([
			expect.objectContaining({ level: "maybe", candidates: ["甲"] }),
		]));

	it("are unsure when the marks are split", () =>
		expect(
			combine([
				["B", "乙"],
				...times<Marks[number]>(4, ["A", "甲"]),
				...times<Marks[number]>(3, ["A", "乙"]),
			])[0],
		).toMatchObject({
			label: "A",
			level: "maybe",
			candidates: ["甲", "乙"],
		}));

	it("are unsure when two people are marked alike", () =>
		expect(
			combine([["B", "丙"], ...times<Marks[number]>(6, ["A", "甲", "乙"])])[0],
		).toMatchObject({ level: "maybe", candidates: ["甲", "乙"] }));

	it("fall back to the conversation, but never surely", () =>
		expect(combine([], [{ label: "D", name: "丁", at: 42 }])).toEqual([
			{
				label: "D",
				level: "maybe",
				candidates: ["丁"],
				evidence: [{ kind: "conversation", at: 42 }],
			},
		]));

	it("trust the screen over the conversation", () =>
		expect(
			combine(
				[["B", "乙"], ...times<Marks[number]>(3, ["A", "甲"])],
				[{ label: "A", name: "丙", at: 5 }],
			)[0],
		).toMatchObject({ level: "likely", candidates: ["甲"] }));

	// A meeting room joins as one participant with several people in it.
	it("never name a room, and keep doubt about those who use one", () => {
		const marks: Marks = [
			...times<Marks[number]>(4, ["A", "ROOM12-18.200"]),
			...times<Marks[number]>(3, ["B", "ROOM12-18.200"]),
			...times<Marks[number]>(3, ["C", "赵六"]),
			...times<Marks[number]>(2, ["C", "ROOM12-18.200"]),
			...times<Marks[number]>(3, ["D", "丁"]),
		];
		expect(combine(marks, [], ["ROOM12-18.200"])).toEqual([
			expect.objectContaining({
				label: "C",
				level: "maybe",
				candidates: ["赵六"],
				evidence: [7, 8, 9].map((at) => ({ kind: "screen", at })),
			}),
			expect.objectContaining({
				label: "D",
				level: "likely",
				candidates: ["丁"],
			}),
		]);
	});

	it("take a name marked for three labels for a room", () =>
		expect(
			combine([
				...times<Marks[number]>(3, ["A", "17楼"]),
				...times<Marks[number]>(3, ["B", "17楼"]),
				...times<Marks[number]>(3, ["C", "17楼"]),
				...times<Marks[number]>(3, ["D", "丁"]),
			]).map(({ label }) => label),
		).toEqual(["D"]));

	it("still name a person who is marked now and then for others", () =>
		expect(
			combine([
				...times<Marks[number]>(6, ["A", "甲"]),
				...times<Marks[number]>(4, ["B", "乙"]),
				...times<Marks[number]>(2, ["B", "乙", "甲"]),
				...times<Marks[number]>(3, ["C", "丙"]),
				...times<Marks[number]>(1, ["C", "甲"]),
			])[0],
		).toMatchObject({ label: "A", level: "likely", candidates: ["甲"] }));

	it("use the conversation for somebody in a room", () =>
		expect(
			combine(
				[
					...times<Marks[number]>(3, ["A", "17楼"]),
					...times<Marks[number]>(3, ["B", "乙"]),
				],
				[{ label: "A", name: "张三", at: 9 }],
				["17楼"],
			)[0],
		).toMatchObject({ level: "maybe", candidates: ["张三"] }));

	it("can name one person for two labels", () =>
		expect(
			combine([
				...times<Marks[number]>(3, ["A", "甲"]),
				...times<Marks[number]>(3, ["B", "甲"]),
			]).map(({ candidates }) => candidates),
		).toEqual([["甲"], ["甲"]]));
});

describe("reading the model's answer", () => {
	it("accepts fenced JSON and drops unusable names", () =>
		expect(
			parseHighlights(
				'```json\n{"frames":{"1":["Zhang, San"],"3":["a:b","x"]},"participants":["Zhang, San","","Speaker A","17楼"],"rooms":["17楼"]}\n```',
				3,
			),
		).toEqual({
			marked: [["Zhang, San"], [], ["x"]],
			participants: ["Zhang, San"],
			rooms: ["17楼"],
		}));

	// Asked for a list, the model miscounts dozens of frames; one wrong entry
	// must not cost the others, nor move them to another moment.
	it("goes by frame number and ignores frames that were not sent", () =>
		expect(
			parseHighlights(
				'{"frames":{"2":["甲"],"9":["乙"],"0":["丙"],"x":["丁"]}}',
				2,
			),
		).toEqual({ marked: [[], ["甲"]], participants: [], rooms: [] }));

	it.each(["no json", '{"frames":[["a"],["b"]]}', '{"frames":"x"}', "[]"])(
		"refuses %s",
		(text) => expect(parseHighlights(text, 2)).toBeNull(),
	);

	it("keeps hints about known labels at real times", () =>
		expect(
			parseContext(
				JSON.stringify({
					participants: ["李四", "李四"],
					hints: [
						{ label: "A", name: "张三", at: 12 },
						{ label: "Speaker B", name: "李四", at: 3 },
						{ label: "Z", name: "王五", at: 1 },
						{ label: "A", name: "赵六", at: "soon" },
						"x",
					],
				}),
				["A", "B"],
			),
		).toEqual({
			participants: ["李四"],
			hints: [
				{ label: "A", name: "张三", at: 12 },
				{ label: "B", name: "李四", at: 3 },
			],
		}));

	it("refuses an answer that is not an object", () =>
		expect(parseContext("sorry", ["A"])).toBeNull());
});

describe("adding voices", () => {
	const screen = (name: string) => ({
		frames: [0, 1, 2, 3, 4, 5].map((t) => ({ t, label: t < 3 ? "A" : "B" })),
		marked: [0, 1, 2, 3, 4, 5].map((t) => [t < 3 ? name : "丙"]),
	});
	const nothing = { frames: [], marked: [] };
	const doubt = {
		frames: [0, 1].map((t) => ({ t, label: "A" })),
		marked: [["甲"], ["乙"]],
	};
	const voice = (
		name: string,
		level: "likely" | "maybe" = "likely",
		aliases: string[] = [],
	) => ({ label: "A", name, aliases, level, at: 42 });
	const suggest = (
		seen: { frames: { t: number; label: string }[]; marked: string[][] },
		heard: ReturnType<typeof voice>,
		rest: Partial<Parameters<typeof combineEvidence>[0]> = {},
	) =>
		combineEvidence({
			...seen,
			hints: [],
			rooms: [],
			labels: ["A", "B"],
			voices: [heard],
			participants: [],
			...rest,
		}).find(({ label }) => label === "A");
	const spoken = { kind: "voice", at: 42 };

	it("is surer when screen and voice agree", () => {
		for (const heard of [
			voice("甲"),
			voice("Jia", "likely", ["甲"]),
			voice("甲", "maybe"),
		]) {
			const suggestion = suggest(screen("甲"), heard);
			expect(suggestion).toMatchObject({ level: "likely", candidates: ["甲"] });
			expect(suggestion?.evidence).toContainEqual(spoken);
			expect(suggestion?.evidence[0]?.kind).toBe("screen");
		}
	});

	it("names both when they disagree", () => {
		expect(
			suggest(screen("甲"), voice("老乙", "likely", ["乙"])),
		).toMatchObject({
			level: "maybe",
			candidates: ["甲", "老乙"],
			evidence: expect.arrayContaining([spoken]),
		});
		expect(suggest(screen("甲"), voice("乙", "maybe"))).toMatchObject({
			level: "likely",
			candidates: ["甲"],
		});
	});

	it.each([
		["without a known spelling", voice("Kevin")],
		["known in another script only", voice("张三", "likely", ["张三"])],
	])("does not doubt the screen for somebody %s", (_, heard) => {
		expect(suggest(screen("Zhang, San"), heard)).toMatchObject({
			level: "likely",
			candidates: ["Zhang, San"],
		});
	});

	it("settles a doubt between two names on screen", () => {
		expect(suggest(doubt, voice("乙"))).toMatchObject({
			level: "likely",
			candidates: ["乙"],
			evidence: [{ kind: "screen", at: 1 }, spoken],
		});
	});

	it("speaks for itself when there is nothing on screen", () => {
		expect(suggest(nothing, voice("甲"))).toEqual({
			label: "A",
			level: "likely",
			candidates: ["甲"],
			evidence: [spoken],
		});
		expect(suggest(nothing, voice("甲", "maybe"))?.level).toBe("maybe");
	});

	it("sets a weak voice beside a name from the conversation", () => {
		const hints = [{ label: "A", name: "乙", at: 7 }];
		expect(suggest(nothing, voice("甲", "maybe"), { hints })).toEqual({
			label: "A",
			level: "maybe",
			candidates: ["甲", "乙"],
			evidence: [spoken, { kind: "conversation", at: 7 }],
		});
		expect(suggest(nothing, voice("乙"), { hints })?.level).toBe("likely");
	});

	it("goes before a nickname from the conversation", () => {
		const hints = [{ label: "A", name: "小强", at: 7 }];
		expect(suggest(nothing, voice("Wang Qiang"), { hints })).toEqual({
			label: "A",
			level: "likely",
			candidates: ["Wang Qiang"],
			evidence: [spoken],
		});
	});

	it.each([
		["is there", voice("Jia", "likely", ["甲 "]), ["甲", "乙"], [], "likely"],
		["may be missing from a short list", voice("丁"), ["甲"], [], "likely"],
		[
			"may sit in a meeting room",
			voice("丁", "likely", ["Ding"]),
			["甲", "乙"],
			["17楼"],
			"likely",
		],
		[
			"is not there under any known spelling",
			voice("丁", "likely", ["Ding"]),
			["Jia", "Yi"],
			[],
			undefined,
		],
		[
			"is not there in the script we know",
			voice("张三", "likely", ["张三"]),
			["Zhang, San", "Li, Si"],
			[],
			"maybe",
		],
		[
			"is not there, among names in two scripts",
			voice("张三", "likely", ["张三"]),
			["Zhang, San", "李四"],
			[],
			"maybe",
		],
		[
			"is not there, but has no known spelling",
			voice("丁"),
			["甲", "乙"],
			[],
			"maybe",
		],
	])("checks who took part: %s", (_, heard, participants, rooms, level) => {
		expect(suggest(nothing, heard, { participants, rooms })?.level).toBe(level);
	});
});
