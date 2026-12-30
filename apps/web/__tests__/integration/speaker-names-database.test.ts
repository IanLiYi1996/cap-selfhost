import { join } from "node:path";
import { decrypt, encrypt } from "@cap/database/crypto";
import { users, videoSpeakerNames, videos } from "@cap/database/schema";
import { eq } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { createPool, type Pool } from "mysql2/promise";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { DrizzleAdapter } from "../../../../packages/database/auth/drizzle-adapter";

const fixture = vi.hoisted(() => ({
	database: undefined as MySql2Database | undefined,
}));
vi.mock("@cap/database", () => ({ db: () => fixture.database }));
vi.mock("@cap/env", async (importOriginal) => ({
	...(await importOriginal<typeof import("@cap/env")>()),
	serverEnv: () => ({ DATABASE_ENCRYPTION_KEY: "ab".repeat(32) }),
}));

import {
	advanceSearch,
	claimComparison,
	claimSuggestions,
	clearSpeakers,
	deletePerson,
	dismissSuggestion,
	finishSuggestions,
	listPeople,
	loadSpeakerNames,
	loadSuggestions,
	mergePeople,
	pendingSuggestions,
	recordingsToCompare,
	remapSpeakerNames,
	renamePerson,
	saveSpeakerNames,
	searchProgress,
	startSearch,
} from "@/lib/speakers/store";
import {
	addVoiceUpload,
	finishVoiceUpload,
	forgetVoice,
	hasVoices,
	listVoices,
	loadVoices,
	removeVoice,
	storeVoice,
	voicesToSample,
} from "@/lib/speakers/voice-store";
import { VOICE_MODEL } from "@/lib/speakers/voices";

// An empty MySQL 8 database, for example from:
//   docker run --rm -e MYSQL_ROOT_PASSWORD=x -e MYSQL_DATABASE=cap -p 33309:3306 mysql:8.0
const databaseUrl = process.env.CAP_SPEAKERS_TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("speaker names in MySQL", () => {
	let pool: Pool;
	const video = { id: "video-1", ownerId: "owner-1" };
	const other = { id: "video-2", ownerId: "owner-1" };
	const database = () => fixture.database as MySql2Database;

	beforeAll(async () => {
		pool = createPool({ uri: databaseUrl, connectionLimit: 5 });
		fixture.database = drizzle(pool);
		await migrate(database(), {
			migrationsFolder: join(
				__dirname,
				"../../../../packages/database/migrations",
			),
		});
	}, 120_000);
	afterAll(() => pool?.end());
	beforeEach(async () => {
		await pool.query("DELETE FROM known_people");
		await pool.query("DELETE FROM voice_searches");
		await pool.query("DELETE FROM users");
		await pool.query("DELETE FROM videos");
		for (const { id, ownerId } of [video, other]) {
			await database()
				.insert(videos)
				.values({
					id,
					ownerId,
					orgId: "org-1",
					name: "Meeting",
					transcriptionStatus: "COMPLETE",
				} as never);
		}
	});

	it("saves, swaps, merges and deletes names", async () => {
		expect(
			await saveSpeakerNames(video, {
				A: { name: "张三", screenName: "Zhang, San" },
				B: { name: "李四" },
			}),
		).toEqual({ A: "张三", B: "李四" });
		await remapSpeakerNames(video.id, { A: "B", B: "A" });
		expect(await loadSpeakerNames(video.id)).toEqual({ A: "李四", B: "张三" });
		await saveSpeakerNames(other, { C: { name: "zhang, san" } });
		expect(await loadSpeakerNames(other.id)).toEqual({ C: "张三" });

		const people = await listPeople("owner-1");
		const id = (name: string) =>
			people.find((person) => person.name === name)?.id ?? "";
		expect(people.find(({ name }) => name === "张三")?.meetings).toBe(2);
		expect(await mergePeople("owner-1", id("李四"), id("张三"))).toEqual([
			video.id,
		]);
		expect(await loadSpeakerNames(video.id)).toEqual({ A: "张三", B: "张三" });
		await deletePerson("owner-1", id("张三"));
		expect(await loadSpeakerNames(video.id)).toEqual({});
	});

	it("claims a run once, even when asked twice at the same time", async () => {
		const claims = await Promise.all([
			claimSuggestions(video.id),
			claimSuggestions(video.id),
		]);
		expect(claims.filter(Boolean)).toHaveLength(1);
		await finishSuggestions(video.id, claims.find(Boolean) ?? "", {
			suggestions: [
				{ label: "A", level: "maybe", candidates: ["甲"], evidence: [] },
			],
			participants: ["甲"],
		});
		expect(await loadSuggestions(video.id)).toMatchObject({
			status: "ready",
			participants: ["甲"],
		});
	});

	// Locking a row that does not exist yet locks the gap, and every other
	// first run waits in it: seen live with four recordings at once.
	it("claims many recordings at the same time", async () => {
		const ids = Array.from({ length: 12 }, (_, i) => `video-many-${i}`);
		for (const id of ids) {
			await database()
				.insert(videos)
				.values({ id, ownerId: "owner-1", orgId: "org-1", name: "x" } as never);
		}
		expect(await Promise.all(ids.map((id) => claimSuggestions(id)))).toEqual(
			ids.map(() => expect.any(String)),
		);
	});

	it("works inside another transaction, and goes with its video", async () => {
		await saveSpeakerNames(video, { A: { name: "张三" } });
		await database().transaction(async (tx) => {
			await remapSpeakerNames(video.id, {}, tx as never);
		});
		expect(await loadSuggestions(video.id)).toMatchObject({
			status: "cleared",
		});
		await database().transaction((tx) => clearSpeakers(video.id, tx as never));
		expect(await loadSuggestions(video.id)).toBeNull();
		await saveSpeakerNames(video, { A: { name: "张三" } });
		await database()
			.delete(videos)
			.where(eq(videos.id, video.id as never));
		expect(await loadSpeakerNames(video.id)).toEqual({});
		expect((await listPeople("owner-1"))[0]?.meetings).toBe(0);
	});

	describe("voices", () => {
		const voice = [0.125, -0.5];
		const rowOf = async (videoId: string, label = "A") =>
			(
				await database()
					.select()
					.from(videoSpeakerNames)
					.where(eq(videoSpeakerNames.videoId, videoId as never))
			).find((row) => row.label === label);
		const personId = async (name: string) =>
			(await listPeople("owner-1")).find((person) => person.name === name)
				?.id ?? "";
		const remember = async (target = video, name = "张三", label = "A") => {
			await saveSpeakerNames(target, { [label]: { name } }, undefined, {
				[label]: name,
			});
			const sample = {
				videoId: target.id,
				label,
				personId: await personId(name),
			};
			expect(await storeVoice(sample, voice)).toBe(true);
			return sample;
		};

		it("keeps a voiceprint encrypted and reads it back", async () => {
			await saveSpeakerNames(video, { A: { name: "张三" } });
			expect(await voicesToSample(video.id)).toEqual([]);
			expect(await hasVoices("owner-1")).toBe(false);
			const sample = await remember();
			const stored = (await rowOf(video.id))?.voiceprint ?? "";
			expect(stored).not.toContain("0.125");
			expect(JSON.parse(await decrypt(stored))).toEqual(voice);
			expect(await hasVoices("owner-1")).toBe(true);
			expect(await loadVoices("owner-1")).toEqual([
				{
					personId: sample.personId,
					name: "张三",
					aliases: [],
					samples: [voice],
				},
			]);
			expect(await hasVoices("owner-2")).toBe(false);
			expect(await loadVoices("owner-2")).toEqual([]);
			expect((await listPeople("owner-1"))[0]).toMatchObject({
				voices: 1,
				remembered: true,
			});
		});

		it("asks for a sample only where somebody consented and none is kept", async () => {
			await saveSpeakerNames(
				video,
				{ A: { name: "张三" }, B: { name: "李四" } },
				undefined,
				{ B: "李四" },
			);
			const wanted = { label: "B", personId: await personId("李四") };
			expect(await voicesToSample(video.id)).toEqual([wanted]);
			await storeVoice({ videoId: video.id, ...wanted }, voice);
			expect(await voicesToSample(video.id)).toEqual([]);
		});

		it("ignores and replaces voiceprints of another model", async () => {
			const { label, personId } = await remember();
			await database()
				.update(videoSpeakerNames)
				.set({ voiceModel: "old", voiceprint: await encrypt("[1,2,3]") });
			expect(await hasVoices("owner-1")).toBe(false);
			expect(await loadVoices("owner-1")).toEqual([]);
			expect((await listPeople("owner-1"))[0]?.voices).toBe(0);
			expect(await voicesToSample(video.id)).toEqual([{ label, personId }]);
			await storeVoice({ videoId: video.id, label, personId }, voice);
			expect((await rowOf(video.id))?.voiceModel).toBe(VOICE_MODEL);
		});

		it("refuses consent given for the person a stale page still shows", async () => {
			await saveSpeakerNames(video, { A: { name: "张三" } });
			await saveSpeakerNames(video, { A: { name: "李四" } });
			const stale = saveSpeakerNames(
				video,
				{ B: { name: "王五" } },
				undefined,
				{
					A: "张三",
				},
			);
			expect(await stale).toBeNull();
			expect(
				(await listPeople("owner-1")).filter((person) => person.remembered),
			).toEqual([]);
			expect(await loadSpeakerNames(video.id)).toEqual({ A: "李四" });
			expect(
				await saveSpeakerNames(video, {}, undefined, { A: "李四" }),
			).toEqual({ A: "李四" });
			expect(await voicesToSample(video.id)).toHaveLength(1);
		});

		it("never sends a voiceprint as a parameter when labels move", async () => {
			await remember();
			await saveSpeakerNames(video, { B: { name: "李四" } });
			const stored = (await rowOf(video.id))?.voiceprint;
			const query = vi.spyOn(pool, "getConnection");
			const statements: string[] = [];
			query.mockImplementation(async () => {
				query.mockRestore();
				const connection = await pool.getConnection();
				const run = connection.query.bind(connection);
				vi.spyOn(connection, "query").mockImplementation(((
					...args: Parameters<typeof run>
				) => {
					statements.push(JSON.stringify(args));
					return run(...args);
				}) as never);
				return connection;
			});
			await remapSpeakerNames(video.id, { A: "B", B: "A" });
			vi.restoreAllMocks();
			expect(statements.join()).toContain("video_speaker_names");
			expect(statements.join()).not.toContain(String(stored));
			expect((await rowOf(video.id, "B"))?.voiceprint).toBe(stored);
			expect(await loadSpeakerNames(video.id)).toEqual({
				A: "李四",
				B: "张三",
			});
		});

		it("counts recordings, not labels", async () => {
			const { personId } = await remember();
			await saveSpeakerNames(video, { B: { name: "张三" } });
			await storeVoice({ videoId: video.id, label: "B", personId }, voice);
			expect((await listPeople("owner-1"))[0]?.voices).toBe(1);
		});

		it("does not store a voice after it was forgotten", async () => {
			const sample = await remember();
			expect(await forgetVoice("owner-2", sample.personId)).toBeNull();
			expect(await forgetVoice("owner-1", sample.personId)).toEqual([]);
			expect(await rowOf(video.id)).toMatchObject({
				voiceprint: null,
				voiceModel: null,
			});
			expect(await storeVoice(sample, voice)).toBe(false);
			expect((await rowOf(video.id))?.voiceprint).toBeNull();
			expect((await listPeople("owner-1"))[0]).toMatchObject({
				name: "张三",
				voices: 0,
				remembered: false,
			});
		});

		it("does not store a voice once the label is someone else", async () => {
			await saveSpeakerNames(video, { A: { name: "张三" } }, undefined, {
				A: "张三",
			});
			const sample = {
				videoId: video.id,
				label: "A",
				personId: await personId("张三"),
			};
			await saveSpeakerNames(video, { A: { name: "李四" } });
			expect(await storeVoice(sample, voice)).toBe(false);
			await saveSpeakerNames(video, { A: null });
			expect(await storeVoice(sample, voice)).toBe(false);
		});

		it("drops the voiceprint only when a label gets another person", async () => {
			await remember();
			await saveSpeakerNames(video, { A: { name: "张三" } });
			expect((await rowOf(video.id))?.voiceprint).not.toBeNull();
			await saveSpeakerNames(video, { A: { name: "李四" } });
			expect(await rowOf(video.id)).toMatchObject({
				personId: await personId("李四"),
				voiceprint: null,
				voiceModel: null,
			});
		});

		it("moves the voiceprint with its name after an edit", async () => {
			await remember();
			await remapSpeakerNames(video.id, { A: "B" });
			expect((await rowOf(video.id, "B"))?.voiceprint).not.toBeNull();
			expect(await rowOf(video.id)).toBeUndefined();
		});

		it("keeps at most ten voiceprints of a person", async () => {
			const { personId } = await remember();
			for (let i = 0; i < 10; i++) {
				const label = `B${i}`;
				await saveSpeakerNames(video, { [label]: { name: "张三" } });
				expect(
					await storeVoice({ videoId: video.id, label, personId }, voice),
				).toBe(i < 9);
			}
			expect(await voicesToSample(video.id)).toEqual([]);
		});

		it("keeps consent when two people are merged", async () => {
			const { personId: from } = await remember();
			await saveSpeakerNames(other, { A: { name: "Zhang, San" } });
			await mergePeople("owner-1", from, await personId("Zhang, San"));
			expect(await listPeople("owner-1")).toMatchObject([
				{ name: "Zhang, San", voices: 1, remembered: true },
			]);
			expect(await loadVoices("owner-1")).toHaveLength(1);
		});

		it("removes voiceprints with the person, the video and the account", async () => {
			const { personId } = await remember();
			await deletePerson("owner-1", personId);
			expect(await rowOf(video.id)).toBeUndefined();

			await remember();
			await database()
				.delete(videos)
				.where(eq(videos.id, video.id as never));
			expect(await rowOf(video.id)).toBeUndefined();

			await remember(other);
			await database()
				.insert(users)
				.values({ id: "owner-1", email: "voice@example.com" } as never);
			await DrizzleAdapter(database() as never).deleteUser?.("owner-1");
			expect(await rowOf(other.id)).toBeUndefined();
			expect(await listPeople("owner-1")).toEqual([]);
		});

		it("lists where a voice was kept, and drops one for good", async () => {
			const { personId } = await remember();
			await remember(other);
			const kept = await listVoices("owner-1", personId);
			expect(kept).toEqual([
				expect.objectContaining({
					videoId: video.id,
					label: "A",
					title: "Meeting",
				}),
				expect.objectContaining({ videoId: other.id, label: "A" }),
			]);
			expect(await listVoices("owner-2", personId)).toBeNull();
			expect(
				await removeVoice("owner-2", personId, {
					videoId: video.id,
					label: "A",
				}),
			).toBe(false);
			expect(
				await removeVoice("owner-1", personId, {
					videoId: video.id,
					label: "A",
				}),
			).toBe(true);
			expect((await rowOf(video.id))?.voiceprint).toBeNull();
			expect(await loadSpeakerNames(video.id)).toEqual({ A: "张三" });
			expect(await listVoices("owner-1", personId)).toHaveLength(1);
			expect(await voicesToSample(video.id)).toEqual([]);
			expect(
				await storeVoice({ videoId: video.id, label: "A", personId }, voice),
			).toBe(false);
		});
	});

	describe("uploaded voices", () => {
		const add = async (name = "张三") => {
			const added = await addVoiceUpload("owner-1", name);
			if (!added) throw new Error("full");
			return added;
		};
		const person = async (name = "张三") =>
			(await listPeople("owner-1")).find((entry) => entry.name === name);

		it("belong to a person, new or known, who agreed", async () => {
			const first = await add();
			expect(await person()).toMatchObject({
				remembered: true,
				uploads: [{ id: first.id, status: "processing", reason: null }],
			});
			expect(await hasVoices("owner-1")).toBe(false);
			expect(await finishVoiceUpload(first.id, { voice: [0.125, 1] })).toBe(
				true,
			);
			expect(await hasVoices("owner-1")).toBe(true);
			const [[stored]] = (await pool.query(
				"SELECT voiceprint FROM person_voice_uploads",
			)) as unknown as [{ voiceprint: string }[]];
			expect(stored?.voiceprint).not.toContain("0.125");
			expect(await loadVoices("owner-1")).toMatchObject([
				{ name: "张三", samples: [[0.125, 1]] },
			]);
			await saveSpeakerNames(video, {
				A: { name: "张三", screenName: "Zhang, San" },
			});
			expect((await add("zhang, san")).personId).toBe(first.personId);
			expect(await listPeople("owner-1")).toHaveLength(1);
		});

		it("are compared together with voices from recordings", async () => {
			await saveSpeakerNames(video, { A: { name: "张三" } }, undefined, {
				A: "张三",
			});
			const { id, personId } = await add();
			await finishVoiceUpload(id, { voice: [1, 0] });
			await storeVoice({ videoId: video.id, label: "A", personId }, [0, 1]);
			const [known] = await loadVoices("owner-1");
			expect(known?.samples).toHaveLength(2);
			expect(known?.samples).toEqual(
				expect.arrayContaining([
					[1, 0],
					[0, 1],
				]),
			);
		});

		it("say why one could not be used, and can be removed", async () => {
			const { id, personId } = await add();
			await finishVoiceUpload(id, { reason: "short" });
			expect((await person())?.uploads).toMatchObject([
				{ id, status: "failed", reason: "short" },
			]);
			expect(await loadVoices("owner-1")).toEqual([]);
			expect(await removeVoice("owner-2", personId, { uploadId: id })).toBe(
				false,
			);
			expect(await removeVoice("owner-1", personId, { uploadId: id })).toBe(
				true,
			);
			expect((await person())?.uploads).toEqual([]);
		});

		it("count as failed once nothing can finish them", async () => {
			await add();
			await pool.query(
				"UPDATE person_voice_uploads SET createdAt = NOW() - INTERVAL 20 MINUTE",
			);
			expect((await person())?.uploads).toMatchObject([
				{ status: "failed", reason: "error" },
			]);
		});

		it("are not kept once forgotten, not even one still being read", async () => {
			const ready = await add();
			await finishVoiceUpload(ready.id, { voice: [1, 0] });
			const late = await add();
			await forgetVoice("owner-1", ready.personId);
			expect(await finishVoiceUpload(late.id, { voice: [1, 0] })).toBe(false);
			expect(await person()).toMatchObject({ uploads: [], remembered: false });
		});

		it("follow a merge, and go with the person and the account", async () => {
			const { id, personId } = await add();
			await finishVoiceUpload(id, { voice: [1, 0] });
			await saveSpeakerNames(video, { A: { name: "老张" } });
			const into = await person("老张");
			await mergePeople("owner-1", personId, into?.id ?? "");
			expect(await loadVoices("owner-1")).toMatchObject([
				{ name: "老张", samples: [[1, 0]] },
			]);
			await deletePerson("owner-1", into?.id ?? "");
			const count = async () =>
				(
					(await pool.query(
						"SELECT COUNT(*) AS n FROM person_voice_uploads",
					)) as unknown as [{ n: number }[]]
				)[0][0]?.n;
			expect(await count()).toBe(0);
			await add();
			await DrizzleAdapter(database() as never).deleteUser?.("owner-1");
			expect(await count()).toBe(0);
		});

		it("make one person, and no more than five, when added at once", async () => {
			await database()
				.insert(users)
				.values({ id: "owner-1", email: "voice@example.com" } as never)
				.onDuplicateKeyUpdate({ set: { email: "voice@example.com" } });
			const added = await Promise.all(
				Array.from({ length: 8 }, () => addVoiceUpload("owner-1", "张三")),
			);
			expect(added.filter(Boolean)).toHaveLength(5);
			expect(await listPeople("owner-1")).toHaveLength(1);
		});

		it("are limited to five that work", async () => {
			const failed = await add();
			await finishVoiceUpload(failed.id, { reason: "mixed" });
			for (let i = 0; i < 5; i++) await add();
			expect(await addVoiceUpload("owner-1", "张三")).toBeNull();
			expect(await addVoiceUpload("owner-1", "李四")).not.toBeNull();
		});
	});

	describe("suggestions of all recordings", () => {
		const suggestion = (label: string, name: string, level = "likely") => ({
			label,
			level: level as "likely" | "maybe",
			candidates: [name],
			evidence: [{ kind: "voice" as const, at: 7 }],
		});
		const finish = async (target = video) => {
			const run = (await claimSuggestions(target.id)) ?? "";
			await finishSuggestions(target.id, run, {
				suggestions: [
					suggestion("A", "张三"),
					suggestion("B", "李四"),
					suggestion("C", "王五", "maybe"),
				],
				participants: ["张三"],
			});
		};

		it("are the likely ones without a name yet", async () => {
			await finish();
			await saveSpeakerNames(video, { A: { name: "张三" } });
			expect(await pendingSuggestions("owner-1")).toMatchObject([
				{
					videoId: video.id,
					title: "Meeting",
					label: "B",
					name: "李四",
					at: 7,
				},
			]);
			expect(await pendingSuggestions("owner-2")).toEqual([]);
		});

		it("stay refused, even after another look", async () => {
			await finish();
			expect(await dismissSuggestion("owner-2", video.id, "A", "张三")).toBe(
				false,
			);
			expect(await dismissSuggestion("owner-1", video.id, "A", "张三")).toBe(
				true,
			);
			await finish();
			expect(
				(await pendingSuggestions("owner-1")).map(({ label }) => label),
			).toEqual(["B"]);
			expect(
				(await loadSuggestions(video.id))?.suggestions.map(
					({ label }) => label,
				),
			).toEqual(["B", "C"]);
		});

		it("keep what is known while a recording is compared again", async () => {
			await finish();
			expect(await claimComparison(video.id)).toEqual(expect.any(String));
			expect(await claimComparison(video.id)).toBeNull();
			expect(await loadSuggestions(video.id)).toMatchObject({
				status: "running",
				participants: ["张三"],
				suggestions: [{ label: "A" }, { label: "B" }, { label: "C" }],
			});
		});

		it("are not overwritten by a run that was given up", async () => {
			const old = (await claimComparison(video.id)) ?? "";
			await pool.query(
				"UPDATE video_speaker_suggestions SET startedAt = NOW() - INTERVAL 20 MINUTE",
			);
			const current = (await claimSuggestions(video.id)) ?? "";
			await finishSuggestions(video.id, old, {
				suggestions: [],
				participants: [],
			});
			expect((await loadSuggestions(video.id))?.status).toBe("running");
			await finishSuggestions(video.id, current, {
				suggestions: [suggestion("A", "张三")],
				participants: [],
			});
			await finishSuggestions(video.id, old, null);
			expect(await loadSuggestions(video.id)).toMatchObject({
				status: "ready",
				suggestions: [{ label: "A" }],
			});
		});

		it("follow a person who is renamed, and end with their voice", async () => {
			const screen = {
				...suggestion("D", "张三"),
				evidence: [{ kind: "screen" as const, at: 3 }],
			};
			const { id, personId } = (await addVoiceUpload("owner-1", "张三")) ?? {
				id: "",
				personId: "",
			};
			await finishVoiceUpload(id, { voice: [1, 0] });
			const run = (await claimSuggestions(video.id)) ?? "";
			await finishSuggestions(video.id, run, {
				suggestions: [suggestion("A", "张三"), suggestion("B", "张三"), screen],
				participants: [],
			});
			await dismissSuggestion("owner-1", video.id, "B", "张三");
			const names = async () =>
				(await pendingSuggestions("owner-1")).map(
					({ label, name }) => `${label} ${name}`,
				);
			await renamePerson("owner-1", personId, "张叁");
			expect(await names()).toEqual(["A 张叁", "D 张三"]);
			await forgetVoice("owner-1", personId);
			expect(await names()).toEqual(["D 张三"]);
		});
	});

	describe("listening to all recordings", () => {
		it("is done once at a time, and counts down", async () => {
			const run = (await startSearch("owner-1", 2)) ?? "";
			expect(await startSearch("owner-1", 5)).toBeNull();
			expect(await startSearch("owner-2", 5)).not.toBeNull();
			expect(await searchProgress("owner-1")).toBe(2);
			await advanceSearch("owner-1", run);
			await advanceSearch("owner-1", "another");
			expect(await searchProgress("owner-1")).toBe(1);
			await advanceSearch("owner-1", run);
			expect(await searchProgress("owner-1")).toBe(0);
			expect(await startSearch("owner-1", 1)).not.toBeNull();
			await pool.query(
				"UPDATE voice_searches SET updatedAt = NOW() - INTERVAL 20 MINUTE",
			);
			expect(await searchProgress("owner-1")).toBe(0);
			expect(await startSearch("owner-1", 3)).not.toBeNull();
		});

		it("leaves a new recording to its own first run", async () => {
			expect(await recordingsToCompare("owner-1")).toEqual([]);
			await claimSuggestions(video.id);
			expect(await recordingsToCompare("owner-1")).toEqual([video.id]);
			await pool.query("UPDATE videos SET createdAt = NOW() - INTERVAL 2 DAY");
			expect((await recordingsToCompare("owner-1")).toSorted()).toEqual([
				video.id,
				other.id,
			]);
			expect(await recordingsToCompare("owner-2")).toEqual([]);
		});
	});
});
