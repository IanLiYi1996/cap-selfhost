import { db } from "@cap/database";
import { nanoId } from "@cap/database/helpers";
import {
	knownPeople,
	personVoiceUploads,
	type SpeakerSuggestion,
	videoSpeakerNames,
	videoSpeakerSuggestions,
	videos,
	voiceSearches,
} from "@cap/database/schema";
import type { User, Video } from "@cap/web-domain";
import {
	and,
	desc,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	lt,
	ne,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { type SpeakerNames, sameName } from "@/lib/speakers/labels";
import { VOICE_MODEL } from "@/lib/speakers/voices";

export type Suggestion = SpeakerSuggestion;

export type Person = {
	id: string;
	name: string;
	aliases: string[];
	meetings: number;
	lastSeenAt: Date | null;
	/** Recordings of theirs with a voice that can be compared. */
	voices: number;
	remembered: boolean;
	uploads: VoiceUpload[];
};

export type VoiceUpload = {
	id: string;
	status: "processing" | "ready" | "failed";
	reason: "short" | "mixed" | "unreadable" | "error" | null;
	createdAt: Date;
};

export type PendingSuggestion = {
	videoId: string;
	title: string;
	recordedAt: Date;
	label: string;
	name: string;
	kind: Suggestion["evidence"][number]["kind"];
	at: number;
};

type Tx = Parameters<Parameters<ReturnType<typeof db>["transaction"]>[0]>[0];
type Connection = ReturnType<typeof db> | Tx;

// Longer than a run can take, so a lost one does not block the next.
const RUN_TTL_MS = 15 * 60 * 1000;
const MAX_COMPARED = 200;
// A new recording is looked at by itself once it has been processed.
const NEW_MS = 24 * 60 * 60 * 1000;

function addAliases(aliases: string[], added: string[]) {
	const all = [...aliases];
	for (const alias of added) {
		if (!all.some((known) => sameName(known, alias))) {
			all.push(alias);
		}
	}
	return all;
}

const nameRows = (connection: Connection, videoId: string) =>
	connection
		.select({
			label: videoSpeakerNames.label,
			personId: videoSpeakerNames.personId,
		})
		.from(videoSpeakerNames)
		.where(eq(videoSpeakerNames.videoId, videoId as Video.VideoId));

async function readNames(
	connection: Connection,
	videoId: string,
): Promise<SpeakerNames> {
	const rows = await nameRows(connection, videoId);
	if (rows.length === 0) return {};
	const people = await connection
		.select()
		.from(knownPeople)
		.where(
			inArray(
				knownPeople.id,
				rows.map((row) => row.personId),
			),
		);
	const names = new Map(people.map((person) => [person.id, person.name]));
	return Object.fromEntries(
		rows.flatMap(({ label, personId }) => {
			const name = names.get(personId);
			return name ? [[label, name]] : [];
		}),
	);
}

export const loadSpeakerNames = (videoId: string): Promise<SpeakerNames> =>
	readNames(db(), videoId);

/**
 * Null when the labels no longer mean what the owner saw: the transcript is
 * being replaced, `isCurrent` finds another one, or somebody in `remember`
 * (label to the name consent was given for) is somebody else by now.
 */
export async function saveSpeakerNames(
	video: { id: string; ownerId: string },
	names: Record<string, { name: string; screenName?: string } | null>,
	isCurrent: () => Promise<boolean> = async () => true,
	remember: Record<string, string> = {},
): Promise<SpeakerNames | null> {
	const videoId = video.id as Video.VideoId;
	const ownerId = video.ownerId as User.UserId;
	return db().transaction(async (tx) => {
		// Edits and transcriptions update this row before they touch labels.
		const [locked] = await tx
			.select({
				transcriptionStatus: videos.transcriptionStatus,
				metadata: videos.metadata,
			})
			.from(videos)
			.where(eq(videos.id, videoId))
			.for("update");
		if (
			locked?.transcriptionStatus !== "COMPLETE" ||
			// Its names were moved already, its captions not yet.
			(
				locked.metadata as {
					editProcessing?: { resultCommitted?: boolean };
				} | null
			)?.editProcessing?.resultCommitted ||
			!(await isCurrent())
		) {
			return null;
		}
		const agreed = Object.entries(remember);
		if (agreed.length > 0) {
			const current = await readNames(tx, videoId);
			const stale = agreed.some(
				([label, name]) => !names[label] && current[label] !== name,
			);
			if (stale) return null;
		}
		const people = await tx
			.select()
			.from(knownPeople)
			.where(eq(knownPeople.ownerId, ownerId));
		const named = new Map(
			(await nameRows(tx, videoId)).map((row) => [row.label, row.personId]),
		);
		for (const [label, entry] of Object.entries(names)) {
			if (!entry) {
				await tx
					.delete(videoSpeakerNames)
					.where(
						and(
							eq(videoSpeakerNames.videoId, videoId),
							eq(videoSpeakerNames.label, label),
						),
					);
				continue;
			}
			const { name, screenName } = entry;
			let person =
				people.find((known) => sameName(known.name, name)) ??
				people.find((known) =>
					known.aliases.some((alias) => sameName(alias, name)),
				);
			// Kept even when it is the name itself: a later rename must not lose it.
			const aliases = addAliases(
				person?.aliases ?? [],
				screenName ? [screenName] : [],
			);
			if (!person) {
				const now = new Date();
				person = {
					id: nanoId(),
					ownerId,
					name,
					aliases,
					voiceConsentAt: null,
					createdAt: now,
					updatedAt: now,
				};
				people.push(person);
				await tx.insert(knownPeople).values(person);
			} else if (aliases.length > person.aliases.length) {
				person.aliases = aliases;
				await tx
					.update(knownPeople)
					.set({ aliases })
					.where(eq(knownPeople.id, person.id));
			}
			// The voice kept on a row is the voice of the person it named.
			const kept = named.get(label) === person.id;
			await tx
				.insert(videoSpeakerNames)
				.values({ videoId, label, personId: person.id })
				.onDuplicateKeyUpdate({
					set: {
						personId: person.id,
						...(kept ? {} : { voiceprint: null, voiceModel: null }),
					},
				});
		}
		if (agreed.length > 0) {
			const owners = (await nameRows(tx, videoId))
				.filter(({ label }) => Object.hasOwn(remember, label))
				.map(({ personId }) => personId);
			await tx
				.update(knownPeople)
				.set({ voiceConsentAt: new Date() })
				.where(
					and(
						inArray(knownPeople.id, owners),
						isNull(knownPeople.voiceConsentAt),
					),
				);
		}
		return readNames(tx, videoId);
	});
}

export async function clearSpeakers(
	videoId: string,
	connection: Connection = db(),
): Promise<void> {
	const id = videoId as Video.VideoId;
	await connection.transaction(async (tx) => {
		await tx.delete(videoSpeakerNames).where(eq(videoSpeakerNames.videoId, id));
		await tx
			.delete(videoSpeakerSuggestions)
			.where(eq(videoSpeakerSuggestions.videoId, id));
	});
}

/**
 * Moves names to the labels a replaced transcript uses. A name without a new
 * label is removed rather than left on someone else.
 */
export async function remapSpeakerNames(
	videoId: string,
	mapping: Record<string, string>,
	connection: Connection = db(),
): Promise<void> {
	const id = videoId as Video.VideoId;
	await connection.transaction(async (tx) => {
		const rows = await nameRows(tx, videoId);
		const row = (label: string) =>
			and(
				eq(videoSpeakerNames.videoId, id),
				eq(videoSpeakerNames.label, label),
			);
		// Renamed in place, by way of a free label because two can swap. The
		// voice on a row is never read out: a database error quotes parameters.
		const moved: [parked: string, label: string][] = [];
		for (const [i, { label: from }] of rows.entries()) {
			const label = Object.hasOwn(mapping, from) ? mapping[from] : undefined;
			if (!label) {
				await tx.delete(videoSpeakerNames).where(row(from));
				continue;
			}
			const parked = `~${i}`;
			await tx
				.update(videoSpeakerNames)
				.set({ label: parked })
				.where(row(from));
			moved.push([parked, label]);
		}
		for (const [parked, label] of moved) {
			await tx.update(videoSpeakerNames).set({ label }).where(row(parked));
		}
		await tx
			.delete(videoSpeakerSuggestions)
			.where(eq(videoSpeakerSuggestions.videoId, id));
		if (moved.length < rows.length) {
			await tx.insert(videoSpeakerSuggestions).values({
				videoId: id,
				status: "cleared",
				suggestions: [],
				participants: [],
				startedAt: new Date(),
			});
		}
	});
}

const isOverdue = (startedAt: Date) =>
	startedAt.getTime() < Date.now() - RUN_TTL_MS;

const withoutDismissed = (
	suggestions: Suggestion[],
	dismissed: { label: string; name: string }[] | null,
): Suggestion[] =>
	suggestions.filter(
		({ label, candidates }) =>
			!dismissed?.some(
				(refused) =>
					refused.label === label && candidates.includes(refused.name),
			),
	);

export async function loadSuggestions(videoId: string) {
	const [row] = await db()
		.select()
		.from(videoSpeakerSuggestions)
		.where(eq(videoSpeakerSuggestions.videoId, videoId as Video.VideoId));
	return row
		? { ...row, suggestions: withoutDismissed(row.suggestions, row.dismissed) }
		: null;
}

/** Newest first: transcribed recordings whose sound a voice task can read. */
export async function recordingsToCompare(ownerId: string): Promise<string[]> {
	const rows = await db()
		.select({ id: videos.id })
		.from(videos)
		.leftJoin(
			videoSpeakerSuggestions,
			eq(videoSpeakerSuggestions.videoId, videos.id),
		)
		.where(
			and(
				eq(videos.ownerId, ownerId as User.UserId),
				eq(videos.transcriptionStatus, "COMPLETE"),
				eq(videos.isScreenshot, false),
				isNull(videos.bucket),
				isNull(videos.storageIntegrationId),
				or(
					isNotNull(videoSpeakerSuggestions.videoId),
					lt(videos.createdAt, new Date(Date.now() - NEW_MS)),
				),
			),
		)
		.orderBy(desc(videos.createdAt))
		.limit(MAX_COMPARED);
	return rows.map(({ id }) => id);
}

/** Null while this user's last search still goes on. */
export async function startSearch(
	ownerId: string,
	recordings: number,
): Promise<string | null> {
	const owner = ownerId as User.UserId;
	const search = {
		runId: nanoId(),
		remaining: recordings,
		updatedAt: new Date(),
	};
	const [taken] = await db()
		.update(voiceSearches)
		.set(search)
		.where(
			and(
				eq(voiceSearches.ownerId, owner),
				or(
					eq(voiceSearches.remaining, 0),
					lt(voiceSearches.updatedAt, new Date(Date.now() - RUN_TTL_MS)),
				),
			),
		);
	if (taken.affectedRows > 0) return search.runId;
	const [added] = await db()
		.insert(voiceSearches)
		.ignore()
		.values({ ownerId: owner, ...search });
	return added.affectedRows > 0 ? search.runId : null;
}

const setRemaining = (
	ownerId: string,
	runId: string,
	remaining: number | SQL,
) =>
	db()
		.update(voiceSearches)
		.set({ remaining: remaining as number, updatedAt: new Date() })
		.where(
			and(
				eq(voiceSearches.ownerId, ownerId as User.UserId),
				eq(voiceSearches.runId, runId),
				gt(voiceSearches.remaining, 0),
			),
		);

export const advanceSearch = (ownerId: string, runId: string) =>
	setRemaining(ownerId, runId, sql`${voiceSearches.remaining} - 1`);

export const endSearch = (ownerId: string, runId: string) =>
	setRemaining(ownerId, runId, 0);

/** How many recordings are still to be listened to. */
export async function searchProgress(ownerId: string): Promise<number> {
	const [search] = await db()
		.select()
		.from(voiceSearches)
		.where(eq(voiceSearches.ownerId, ownerId as User.UserId));
	return search && !isOverdue(search.updatedAt) ? search.remaining : 0;
}

/** The likely ones in all of an owner's recordings that have no name yet. */
export async function pendingSuggestions(
	ownerId: string,
): Promise<PendingSuggestion[]> {
	const rows = await db()
		.select({
			videoId: videos.id,
			title: videos.name,
			recordedAt: videos.createdAt,
			suggestions: videoSpeakerSuggestions.suggestions,
			dismissed: videoSpeakerSuggestions.dismissed,
		})
		.from(videoSpeakerSuggestions)
		.innerJoin(videos, eq(videos.id, videoSpeakerSuggestions.videoId))
		.where(eq(videos.ownerId, ownerId as User.UserId))
		.orderBy(desc(videos.createdAt));
	if (rows.length === 0) return [];
	const named = await db()
		.select({
			videoId: videoSpeakerNames.videoId,
			label: videoSpeakerNames.label,
		})
		.from(videoSpeakerNames)
		.where(
			inArray(
				videoSpeakerNames.videoId,
				rows.map((row) => row.videoId),
			),
		);
	const isNamed = new Set(named.map((row) => `${row.videoId}/${row.label}`));
	return rows.flatMap(({ suggestions, dismissed, ...video }) =>
		withoutDismissed(suggestions, dismissed).flatMap(
			({ label, level, candidates, evidence }): PendingSuggestion[] => {
				const [name] = candidates;
				const [first] = evidence;
				return level === "likely" &&
					name &&
					first &&
					!isNamed.has(`${video.videoId}/${label}`)
					? [{ ...video, label, name, ...first }]
					: [];
			},
		),
	);
}

/**
 * Keeps suggestions made by voice in line with the person they mean: under the
 * new name, or gone with null. Those read on screen stay as they were read.
 */
export async function followPerson(
	tx: Tx,
	ownerId: string,
	from: string,
	to: string | null,
): Promise<void> {
	const rows = await tx
		.select({
			videoId: videoSpeakerSuggestions.videoId,
			suggestions: videoSpeakerSuggestions.suggestions,
			dismissed: videoSpeakerSuggestions.dismissed,
		})
		.from(videoSpeakerSuggestions)
		.innerJoin(videos, eq(videos.id, videoSpeakerSuggestions.videoId))
		.where(eq(videos.ownerId, ownerId as User.UserId));
	for (const { videoId, suggestions, dismissed } of rows) {
		const isTheirs = ({ candidates, evidence }: Suggestion) =>
			candidates.includes(from) &&
			evidence.every(({ kind }) => kind === "voice");
		const refused = dismissed?.some(({ name }) => name === from);
		if (!suggestions.some(isTheirs) && !(refused && to)) continue;
		await tx
			.update(videoSpeakerSuggestions)
			.set({
				suggestions: suggestions.flatMap((suggestion) =>
					isTheirs(suggestion)
						? to
							? [{ ...suggestion, candidates: [to] }]
							: []
						: [suggestion],
				),
				// Refusals of the old name stay for what the screen still shows.
				...(refused && to
					? {
							dismissed: [
								...(dismissed ?? []),
								...(dismissed ?? [])
									.filter(({ name }) => name === from)
									.map((refusal) => ({ ...refusal, name: to })),
							],
						}
					: {}),
			})
			.where(eq(videoSpeakerSuggestions.videoId, videoId));
	}
}

/** False when the recording is not this user's or has no suggestions. */
export async function dismissSuggestion(
	ownerId: string,
	videoId: string,
	label: string,
	name: string,
): Promise<boolean> {
	return db().transaction(async (tx) => {
		const [video] = await tx
			.select({ ownerId: videos.ownerId })
			.from(videos)
			.where(eq(videos.id, videoId as Video.VideoId));
		if (video?.ownerId !== ownerId) return false;
		const [row] = await tx
			.select({ dismissed: videoSpeakerSuggestions.dismissed })
			.from(videoSpeakerSuggestions)
			.where(eq(videoSpeakerSuggestions.videoId, videoId as Video.VideoId))
			.for("update");
		if (!row) return false;
		await tx
			.update(videoSpeakerSuggestions)
			.set({ dismissed: [...(row.dismissed ?? []), { label, name }] })
			.where(eq(videoSpeakerSuggestions.videoId, videoId as Video.VideoId));
		return true;
	});
}

/** Claims a run that only listens again: what is known stays until it ends. */
export const claimComparison = (videoId: string): Promise<string | null> =>
	claimRun(videoId, true);

export const claimSuggestions = (videoId: string): Promise<string | null> =>
	claimRun(videoId, false);

/**
 * The run that was claimed; null while another is under way. Two plain statements rather than a
 * locked read: locking a row that does not exist yet locks the gap around it,
 * and first runs of several recordings then deadlock on their inserts.
 */
async function claimRun(
	videoId: string,
	keep: boolean,
): Promise<string | null> {
	const id = videoId as Video.VideoId;
	const now = new Date();
	const runId = nanoId();
	const run = {
		status: "running" as const,
		runId,
		suggestions: [],
		participants: [],
		startedAt: now,
	};
	const [taken] = await db()
		.update(videoSpeakerSuggestions)
		.set(keep ? { status: run.status, runId, startedAt: run.startedAt } : run)
		.where(
			and(
				eq(videoSpeakerSuggestions.videoId, id),
				or(
					ne(videoSpeakerSuggestions.status, "running"),
					lt(
						videoSpeakerSuggestions.startedAt,
						new Date(now.getTime() - RUN_TTL_MS),
					),
				),
			),
		);
	if (taken.affectedRows > 0) return runId;
	const [added] = await db()
		.insert(videoSpeakerSuggestions)
		.ignore()
		.values({ videoId: id, ...run });
	return added.affectedRows > 0 ? runId : null;
}

/** Does nothing once a newer transcript or another run took its place. */
export async function finishSuggestions(
	videoId: string,
	runId: string,
	result: { suggestions: Suggestion[]; participants: string[] } | null,
): Promise<void> {
	await db()
		.update(videoSpeakerSuggestions)
		.set(result ? { status: "ready", ...result } : { status: "failed" })
		.where(
			and(
				eq(videoSpeakerSuggestions.videoId, videoId as Video.VideoId),
				eq(videoSpeakerSuggestions.status, "running"),
				eq(videoSpeakerSuggestions.runId, runId),
			),
		);
}

export async function listPeople(ownerId: string): Promise<Person[]> {
	const people = await db()
		.select()
		.from(knownPeople)
		.where(eq(knownPeople.ownerId, ownerId as User.UserId));
	if (people.length === 0) return [];
	const rows = await db()
		.select({
			videoId: videoSpeakerNames.videoId,
			personId: videoSpeakerNames.personId,
			voiceModel: videoSpeakerNames.voiceModel,
		})
		.from(videoSpeakerNames)
		.where(
			inArray(
				videoSpeakerNames.personId,
				people.map((person) => person.id),
			),
		);
	const uploads = await db()
		.select({
			id: personVoiceUploads.id,
			personId: personVoiceUploads.personId,
			status: personVoiceUploads.status,
			reason: personVoiceUploads.reason,
			createdAt: personVoiceUploads.createdAt,
		})
		.from(personVoiceUploads)
		.where(
			inArray(
				personVoiceUploads.personId,
				people.map((person) => person.id),
			),
		);
	const videoIds = [...new Set(rows.map((row) => row.videoId))];
	const recordings =
		videoIds.length === 0
			? []
			: await db()
					.select({ id: videos.id, createdAt: videos.createdAt })
					.from(videos)
					.where(inArray(videos.id, videoIds));
	const recordedAt = new Map(
		recordings.map((video) => [video.id, video.createdAt.getTime()]),
	);
	return people
		.map(({ id, name, aliases, voiceConsentAt }) => {
			const own = rows.filter((row) => row.personId === id);
			const seen = new Set(own.map((row) => row.videoId));
			const times = [...seen].flatMap((video) => recordedAt.get(video) ?? []);
			return {
				id,
				name,
				aliases,
				meetings: seen.size,
				lastSeenAt: times.length > 0 ? new Date(Math.max(...times)) : null,
				voices: new Set(
					own
						.filter((row) => row.voiceModel === VOICE_MODEL)
						.map((row) => row.videoId),
				).size,
				remembered: Boolean(voiceConsentAt),
				uploads: uploads
					.filter((upload) => upload.personId === id)
					.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
					.map(
						({ personId: _, ...upload }): VoiceUpload =>
							upload.status === "processing" && isOverdue(upload.createdAt)
								? { ...upload, status: "failed", reason: "error" }
								: upload,
					),
			};
		})
		.sort((a, b) => a.name.localeCompare(b.name));
}

export async function ownPeople(tx: Tx, ownerId: string, ids: string[]) {
	const people = await tx
		.select()
		.from(knownPeople)
		.where(
			and(
				eq(knownPeople.ownerId, ownerId as User.UserId),
				inArray(knownPeople.id, ids),
			),
		)
		.for("update");
	return ids.map((id) => people.find((person) => person.id === id));
}

async function videosWith(tx: Tx, personId: string): Promise<string[]> {
	const rows = await tx
		.select({ videoId: videoSpeakerNames.videoId })
		.from(videoSpeakerNames)
		.where(eq(videoSpeakerNames.personId, personId));
	return [...new Set(rows.map((row) => row.videoId))];
}

/** Null when the person is not this user's; otherwise the videos affected. */
export async function renamePerson(
	ownerId: string,
	id: string,
	name: string,
): Promise<string[] | null> {
	return db().transaction(async (tx) => {
		const [person] = await ownPeople(tx, ownerId, [id]);
		if (!person) return null;
		await tx.update(knownPeople).set({ name }).where(eq(knownPeople.id, id));
		await followPerson(tx, ownerId, person.name, name);
		return videosWith(tx, id);
	});
}

export async function removeAlias(
	ownerId: string,
	id: string,
	alias: string,
): Promise<string[] | null> {
	return db().transaction(async (tx) => {
		const [person] = await ownPeople(tx, ownerId, [id]);
		if (!person) return null;
		await tx
			.update(knownPeople)
			.set({ aliases: person.aliases.filter((known) => known !== alias) })
			.where(eq(knownPeople.id, id));
		return [];
	});
}

export async function mergePeople(
	ownerId: string,
	fromId: string,
	intoId: string,
): Promise<string[] | null> {
	if (fromId === intoId) return null;
	return db().transaction(async (tx) => {
		const [from, into] = await ownPeople(tx, ownerId, [fromId, intoId]);
		if (!from || !into) return null;
		const affected = await videosWith(tx, fromId);
		await tx
			.update(videoSpeakerNames)
			.set({ personId: intoId })
			.where(eq(videoSpeakerNames.personId, fromId));
		await tx
			.update(personVoiceUploads)
			.set({ personId: intoId })
			.where(eq(personVoiceUploads.personId, fromId));
		await tx
			.update(knownPeople)
			.set({
				aliases: addAliases(into.aliases, [from.name, ...from.aliases]),
				voiceConsentAt: into.voiceConsentAt ?? from.voiceConsentAt,
			})
			.where(eq(knownPeople.id, intoId));
		await tx.delete(knownPeople).where(eq(knownPeople.id, fromId));
		await followPerson(tx, ownerId, from.name, into.name);
		return affected;
	});
}

export async function deletePerson(
	ownerId: string,
	id: string,
): Promise<string[] | null> {
	return db().transaction(async (tx) => {
		const [person] = await ownPeople(tx, ownerId, [id]);
		if (!person) return null;
		const affected = await videosWith(tx, id);
		await tx
			.delete(videoSpeakerNames)
			.where(eq(videoSpeakerNames.personId, id));
		await tx.delete(knownPeople).where(eq(knownPeople.id, id));
		await followPerson(tx, ownerId, person.name, null);
		return affected;
	});
}
