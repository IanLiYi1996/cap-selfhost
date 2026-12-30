import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Where = (row: Row) => boolean;

const tables = vi.hoisted(() => new Map<unknown, Record<string, unknown>[]>());
const selected = vi.hoisted(() => new Map<unknown, (string[] | "all")[]>());

vi.mock("drizzle-orm", async (importOriginal) => ({
	...(await importOriginal<typeof import("drizzle-orm")>()),
	eq:
		(column: { name: string }, value: unknown): Where =>
		(row) =>
			row[column.name] === value,
	inArray:
		(column: { name: string }, values: unknown[]): Where =>
		(row) =>
			values.includes(row[column.name]),
	ne:
		(column: { name: string }, value: unknown): Where =>
		(row) =>
			row[column.name] !== value,
	lt:
		(column: { name: string }, value: Date): Where =>
		(row) =>
			(row[column.name] as Date) < value,
	or:
		(...conditions: Where[]): Where =>
		(row) =>
			conditions.some((condition) => condition(row)),
	and:
		(...conditions: Where[]): Where =>
		(row) =>
			conditions.every((condition) => condition(row)),
}));

vi.mock("@cap/database", () => {
	const rowsOf = (table: unknown) => {
		const rows = tables.get(table) ?? [];
		tables.set(table, rows);
		return rows;
	};
	const connection = {
		select: (columns?: Row) => ({
			from: (table: unknown) => ({
				innerJoin: () => ({ where: async () => [] }),
				where: (where: Where) => {
					selected.set(table, [
						...(selected.get(table) ?? []),
						columns ? Object.keys(columns) : "all",
					]);
					const rows = structuredClone(rowsOf(table).filter(where));
					return Object.assign(Promise.resolve(rows), {
						for: async () => rows,
					});
				},
			}),
		}),
		update: (table: unknown) => ({
			set: (values: Row) => ({
				where: async (where: Where) => {
					const rows = rowsOf(table).filter(where);
					for (const row of rows) Object.assign(row, values);
					return [{ affectedRows: rows.length }];
				},
			}),
		}),
		insert: (table: unknown) => {
			const key = (row: Row) =>
				"label" in row
					? `${row.videoId}/${row.label}`
					: (row.id ?? row.videoId);
			const write = (input: Row | Row[], set?: Row) => {
				let added = 0;
				for (const value of [input].flat()) {
					const existing = rowsOf(table).find((row) => key(row) === key(value));
					if (existing) Object.assign(existing, set ?? {});
					else {
						rowsOf(table).push(structuredClone(value));
						added++;
					}
				}
				return [{ affectedRows: added }];
			};
			return {
				ignore: () => ({ values: async (input: Row) => write(input) }),
				values: (input: Row | Row[]) => ({
					onDuplicateKeyUpdate: async ({ set }: { set: Row }) =>
						write(input, set),
					// biome-ignore lint/suspicious/noThenProperty: drizzle queries are thenables
					then: (done: (value: undefined) => void) => {
						write(input);
						done(undefined);
					},
				}),
			};
		},
		delete: (table: unknown) => ({
			where: async (where: Where) => {
				tables.set(
					table,
					rowsOf(table).filter((row) => !where(row)),
				);
			},
		}),
		transaction: (run: (tx: unknown) => Promise<unknown>) => run(connection),
	};
	return { db: () => connection };
});

import { knownPeople, videoSpeakerNames, videos } from "@cap/database/schema";
import {
	claimSuggestions,
	clearSpeakers,
	deletePerson,
	finishSuggestions,
	listPeople,
	loadSpeakerNames,
	loadSuggestions,
	mergePeople,
	remapSpeakerNames,
	removeAlias,
	renamePerson,
	saveSpeakerNames,
} from "@/lib/speakers/store";

const v1 = { id: "v1", ownerId: "me" };
const v2 = { id: "v2", ownerId: "me" };
const theirs = { id: "v3", ownerId: "someone" };
const named = (name: string, screenName?: string) => ({ name, screenName });
const personId = async (name: string, owner = "me") =>
	(await listPeople(owner)).find((person) => person.name === name)?.id ?? "";

let run: string | null;
beforeEach(() => {
	run = null;
	tables.clear();
	tables.set(
		videos,
		[v1, v2, theirs].map((video, i) => ({
			...video,
			transcriptionStatus: "COMPLETE",
			metadata: null,
			createdAt: new Date(Date.UTC(2026, 0, i + 1)),
		})),
	);
});

describe("speaker names", () => {
	it("keeps one person behind two labels, and clears one alone", async () => {
		await saveSpeakerNames(v1, { A: named("张三"), B: named("张三") });
		expect(tables.get(knownPeople)).toHaveLength(1);
		expect(await loadSpeakerNames("v1")).toEqual({ A: "张三", B: "张三" });
		expect(await saveSpeakerNames(v1, { A: null })).toEqual({ B: "张三" });
		expect(await loadSpeakerNames("v1")).toEqual({ B: "张三" });
	});

	it("knows a person by the name the screen showed", async () => {
		await saveSpeakerNames(v1, { A: named("张三", "Zhang, San") });
		await saveSpeakerNames(v2, { C: named("zhang,  san") });
		expect(await loadSpeakerNames("v2")).toEqual({ C: "张三" });
		expect(await listPeople("me")).toMatchObject([
			{
				name: "张三",
				aliases: ["Zhang, San"],
				meetings: 2,
				lastSeenAt: new Date("2026-01-02"),
			},
		]);
	});

	it("never uses or changes another user's people", async () => {
		await saveSpeakerNames(v1, { A: named("张三") });
		await saveSpeakerNames(theirs, { A: named("张三") });
		expect(tables.get(knownPeople)).toHaveLength(2);
		const other = await personId("张三", "someone");
		const mine = await personId("张三");
		expect(await renamePerson("me", other, "x")).toBeNull();
		expect(await deletePerson("me", other)).toBeNull();
		expect(await mergePeople("me", other, mine)).toBeNull();
		expect(await mergePeople("me", mine, other)).toBeNull();
		expect(await loadSpeakerNames("v3")).toEqual({ A: "张三" });
	});

	it("renames, merges and deletes across recordings", async () => {
		await saveSpeakerNames(v1, { A: named("张三", "Zhang, San") });
		await saveSpeakerNames(v2, { B: named("老张") });
		expect(await renamePerson("me", await personId("张三"), "张叁")).toEqual([
			"v1",
		]);
		expect(await loadSpeakerNames("v1")).toEqual({ A: "张叁" });
		expect(
			await mergePeople("me", await personId("老张"), await personId("张叁")),
		).toEqual(["v2"]);
		expect(await loadSpeakerNames("v2")).toEqual({ B: "张叁" });
		expect((await listPeople("me"))[0]?.aliases).toEqual([
			"Zhang, San",
			"老张",
		]);
		expect(
			(await deletePerson("me", await personId("张叁")))?.toSorted(),
		).toEqual(["v1", "v2"]);
		expect(await loadSpeakerNames("v1")).toEqual({});
		expect(await listPeople("me")).toEqual([]);
	});

	it("does not give a renamed person's old name to them again", async () => {
		await saveSpeakerNames(v1, { A: named("张三") });
		await renamePerson("me", await personId("张三"), "李四");
		await saveSpeakerNames(v2, { A: named("张三") });
		expect(await loadSpeakerNames("v2")).toEqual({ A: "张三" });
		expect(await loadSpeakerNames("v1")).toEqual({ A: "李四" });
	});

	it("still knows a screen name after its person got a proper one", async () => {
		await saveSpeakerNames(v1, { A: named("Zhang, San", "Zhang, San") });
		await renamePerson("me", await personId("Zhang, San"), "张三");
		await saveSpeakerNames(v2, { A: named("Zhang, San", "Zhang, San") });
		expect(await loadSpeakerNames("v2")).toEqual({ A: "张三" });
	});

	it("prefers the person who has the name over one also known by it", async () => {
		await saveSpeakerNames(v1, { A: named("李四", "张三"), B: named("王五") });
		await renamePerson("me", await personId("王五"), "张三");
		await saveSpeakerNames(v2, { A: named("张三") });
		expect(tables.get(knownPeople)).toHaveLength(2);
		expect(await loadSpeakerNames("v2")).toEqual({ A: "张三" });
	});

	it("can forget another way a name is written", async () => {
		await saveSpeakerNames(v1, { A: named("李四", "Zhang, San") });
		const id = await personId("李四");
		expect(await removeAlias("someone", id, "Zhang, San")).toBeNull();
		expect(await removeAlias("me", id, "Zhang, San")).toEqual([]);
		await saveSpeakerNames(v2, { A: named("Zhang, San") });
		expect(await loadSpeakerNames("v2")).toEqual({ A: "Zhang, San" });
	});

	it.each([
		["being transcribed again", { transcriptionStatus: "PROCESSING" }],
		[
			"whose captions an edit is rewriting",
			{ metadata: { editProcessing: { resultCommitted: true } } },
		],
	])("are not saved for a video %s", async (_, change) => {
		Object.assign(tables.get(videos)?.[0] ?? {}, change);
		expect(await saveSpeakerNames(v1, { A: named("张三") })).toBeNull();
		expect(await loadSpeakerNames("v1")).toEqual({});
	});

	// A failed edit leaves its state behind; that must not block names for good.
	it("are saved while an edit has not replaced anything", async () => {
		Object.assign(tables.get(videos)?.[0] ?? {}, {
			metadata: { editProcessing: { dispatch: "accepted" } },
		});
		expect(await saveSpeakerNames(v1, { A: named("张三") })).toEqual({
			A: "张三",
		});
	});

	it("are not saved once the transcript is another", async () => {
		expect(
			await saveSpeakerNames(v1, { A: named("张三") }, async () => false),
		).toBeNull();
		expect(tables.get(knownPeople) ?? []).toEqual([]);
	});

	it("does not merge a person into themselves", async () => {
		await saveSpeakerNames(v1, { A: named("张三") });
		const id = await personId("张三");
		expect(await mergePeople("me", id, id)).toBeNull();
		expect(await loadSpeakerNames("v1")).toEqual({ A: "张三" });
	});
});

describe("after a transcript changed", () => {
	it("moves names to the new labels and says when one was dropped", async () => {
		await saveSpeakerNames(v1, { A: named("张三"), B: named("李四") });
		await remapSpeakerNames("v1", { A: "B" });
		expect(await loadSpeakerNames("v1")).toEqual({ B: "张三" });
		expect(await loadSuggestions("v1")).toMatchObject({ status: "cleared" });
	});

	it("drops only the suggestions when every name still fits", async () => {
		await saveSpeakerNames(v1, { A: named("张三"), B: named("李四") });
		run = await claimSuggestions("v1");
		await remapSpeakerNames("v1", { A: "B", B: "A" });
		expect(await loadSpeakerNames("v1")).toEqual({ B: "张三", A: "李四" });
		expect(await loadSuggestions("v1")).toBeNull();
	});

	it("clears everything for a new transcription", async () => {
		await saveSpeakerNames(v1, { A: named("张三") });
		run = await claimSuggestions("v1");
		await clearSpeakers("v1");
		expect(await loadSpeakerNames("v1")).toEqual({});
		expect(await loadSuggestions("v1")).toBeNull();
	});
});

describe("suggestions", () => {
	it("run once at a time, and again when a run was lost", async () => {
		vi.useFakeTimers({ now: new Date("2026-01-01T00:00:00Z") });
		try {
			run = await claimSuggestions("v1");
			expect(run).toEqual(expect.any(String));
			expect(await claimSuggestions("v1")).toBeNull();
			vi.setSystemTime(new Date("2026-01-01T00:16:00Z"));
			run = await claimSuggestions("v1");
			expect(run).toEqual(expect.any(String));
			await finishSuggestions("v1", run ?? "", null);
			expect(await loadSuggestions("v1")).toMatchObject({ status: "failed" });
			run = await claimSuggestions("v1");
			expect(run).toEqual(expect.any(String));
		} finally {
			vi.useRealTimers();
		}
	});

	it("are stored with the participants", async () => {
		const suggestion = {
			label: "A",
			level: "likely" as const,
			candidates: ["甲"],
			evidence: [{ kind: "screen" as const, at: 3 }],
		};
		run = await claimSuggestions("v1");
		await finishSuggestions("v1", run ?? "", {
			suggestions: [suggestion],
			participants: ["甲", "乙"],
		});
		expect(await loadSuggestions("v1")).toMatchObject({
			status: "ready",
			suggestions: [suggestion],
			participants: ["甲", "乙"],
		});
	});

	it("are not stored once the transcript was replaced", async () => {
		run = await claimSuggestions("v1");
		await clearSpeakers("v1");
		await finishSuggestions("v1", run ?? "", {
			suggestions: [],
			participants: ["甲"],
		});
		expect(await loadSuggestions("v1")).toBeNull();
	});
});

it("never reads voiceprints to show a transcript or the list of people", async () => {
	await saveSpeakerNames(v1, { A: { name: "张三" } });
	selected.clear();
	await loadSpeakerNames(v1.id);
	await listPeople(v1.ownerId);
	const reads = selected.get(videoSpeakerNames) ?? [];
	expect(reads).toHaveLength(2);
	for (const columns of reads) {
		expect(columns).not.toBe("all");
		expect(columns).not.toContain("voiceprint");
	}
});
