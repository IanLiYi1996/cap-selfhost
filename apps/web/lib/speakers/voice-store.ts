import { db } from "@cap/database";
import { decrypt, encrypt } from "@cap/database/crypto";
import { nanoId } from "@cap/database/helpers";
import {
	knownPeople,
	personVoiceUploads,
	users,
	videoSpeakerNames,
	videos,
} from "@cap/database/schema";
import type { User, Video } from "@cap/web-domain";
import { and, eq, inArray, isNotNull, isNull, ne, or } from "drizzle-orm";
import { sameName } from "@/lib/speakers/labels";
import { followPerson, ownPeople } from "@/lib/speakers/store";
import { VOICE_MODEL, type Voiceprint } from "@/lib/speakers/voices";

export type KnownVoice = {
	personId: string;
	name: string;
	aliases: string[];
	samples: Voiceprint[];
};

const MAX_SAMPLES = 10;
const MAX_UPLOADS = 5;
// In place of a model: the owner removed this one, so it is not taken again.
const REMOVED = "removed";

const consented = (ownerId: string) =>
	and(
		eq(knownPeople.ownerId, ownerId as User.UserId),
		isNotNull(knownPeople.voiceConsentAt),
	);
const comparable = () =>
	and(
		eq(videoSpeakerNames.voiceModel, VOICE_MODEL),
		isNotNull(videoSpeakerNames.voiceprint),
	);

/** Labels of people who agreed and whose voice here is not kept yet. */
export async function voicesToSample(
	videoId: string,
): Promise<{ label: string; personId: string }[]> {
	const rows = await db()
		.select({
			label: videoSpeakerNames.label,
			personId: videoSpeakerNames.personId,
			voiceModel: videoSpeakerNames.voiceModel,
		})
		.from(videoSpeakerNames)
		.innerJoin(knownPeople, eq(knownPeople.id, videoSpeakerNames.personId))
		.where(
			and(
				eq(videoSpeakerNames.videoId, videoId as Video.VideoId),
				isNotNull(knownPeople.voiceConsentAt),
			),
		);
	const missing = rows.filter(
		(row) => row.voiceModel !== VOICE_MODEL && row.voiceModel !== REMOVED,
	);
	if (missing.length === 0) return [];
	const kept = await db()
		.select({ personId: videoSpeakerNames.personId })
		.from(videoSpeakerNames)
		.where(
			and(
				comparable(),
				inArray(
					videoSpeakerNames.personId,
					missing.map((row) => row.personId),
				),
			),
		);
	return missing
		.filter(
			({ personId }) =>
				kept.filter((row) => row.personId === personId).length < MAX_SAMPLES,
		)
		.map(({ label, personId }) => ({ label, personId }));
}

/**
 * False when the voice may no longer be kept: computing it takes minutes, in
 * which it can be forgotten or the label given to somebody else.
 */
export async function storeVoice(
	{
		videoId,
		label,
		personId,
	}: { videoId: string; label: string; personId: string },
	voice: Voiceprint,
): Promise<boolean> {
	const voiceprint = await encrypt(JSON.stringify(voice));
	return db().transaction(async (tx) => {
		const [person] = await tx
			.select({ voiceConsentAt: knownPeople.voiceConsentAt })
			.from(knownPeople)
			.where(eq(knownPeople.id, personId))
			.for("update");
		if (!person?.voiceConsentAt) return false;
		const kept = await tx
			.select({ videoId: videoSpeakerNames.videoId })
			.from(videoSpeakerNames)
			.where(and(comparable(), eq(videoSpeakerNames.personId, personId)));
		if (kept.length >= MAX_SAMPLES) return false;
		const [stored] = await tx
			.update(videoSpeakerNames)
			.set({ voiceprint, voiceModel: VOICE_MODEL })
			.where(
				and(
					eq(videoSpeakerNames.videoId, videoId as Video.VideoId),
					eq(videoSpeakerNames.label, label),
					eq(videoSpeakerNames.personId, personId),
					or(
						isNull(videoSpeakerNames.voiceModel),
						ne(videoSpeakerNames.voiceModel, REMOVED),
					),
				),
			);
		return stored.affectedRows > 0;
	});
}

const comparableUpload = () =>
	and(
		eq(personVoiceUploads.status, "ready"),
		eq(personVoiceUploads.voiceModel, VOICE_MODEL),
		isNotNull(personVoiceUploads.voiceprint),
	);

export async function hasVoices(ownerId: string): Promise<boolean> {
	const [recorded] = await db()
		.select({ personId: videoSpeakerNames.personId })
		.from(videoSpeakerNames)
		.innerJoin(knownPeople, eq(knownPeople.id, videoSpeakerNames.personId))
		.where(and(consented(ownerId), comparable()))
		.limit(1);
	if (recorded) return true;
	const [uploaded] = await db()
		.select({ personId: personVoiceUploads.personId })
		.from(personVoiceUploads)
		.innerJoin(knownPeople, eq(knownPeople.id, personVoiceUploads.personId))
		.where(and(consented(ownerId), comparableUpload()))
		.limit(1);
	return Boolean(uploaded);
}

/** The voices this owner may compare with, by person. */
export async function loadVoices(ownerId: string): Promise<KnownVoice[]> {
	const person = {
		personId: knownPeople.id,
		name: knownPeople.name,
		aliases: knownPeople.aliases,
	};
	const [recorded, uploaded] = await Promise.all([
		db()
			.select({ ...person, voiceprint: videoSpeakerNames.voiceprint })
			.from(videoSpeakerNames)
			.innerJoin(knownPeople, eq(knownPeople.id, videoSpeakerNames.personId))
			.where(and(consented(ownerId), comparable())),
		db()
			.select({ ...person, voiceprint: personVoiceUploads.voiceprint })
			.from(personVoiceUploads)
			.innerJoin(knownPeople, eq(knownPeople.id, personVoiceUploads.personId))
			.where(and(consented(ownerId), comparableUpload())),
	]);
	const rows = [...recorded, ...uploaded];
	const samples = await Promise.all(
		rows.map(
			async ({ voiceprint }) =>
				JSON.parse(await decrypt(voiceprint ?? "")) as Voiceprint,
		),
	);
	const people = new Map<string, KnownVoice>();
	rows.forEach(({ personId, name, aliases }, i) => {
		const known = people.get(personId) ?? {
			personId,
			name,
			aliases,
			samples: [],
		};
		known.samples.push(samples[i] ?? []);
		people.set(personId, known);
	});
	return [...people.values()];
}

/**
 * Starts keeping a voice given on its own, for somebody who agreed to it.
 * Null when this person has as many as are kept.
 */
export async function addVoiceUpload(
	ownerId: string,
	name: string,
): Promise<{ id: string; personId: string } | null> {
	return db().transaction(async (tx) => {
		// One at a time, or two for a new name would make two people.
		await tx
			.select({ id: users.id })
			.from(users)
			.where(eq(users.id, ownerId as User.UserId))
			.for("update");
		const people = await tx
			.select({
				id: knownPeople.id,
				name: knownPeople.name,
				aliases: knownPeople.aliases,
			})
			.from(knownPeople)
			.where(eq(knownPeople.ownerId, ownerId as User.UserId));
		const known =
			people.find((person) => sameName(person.name, name)) ??
			people.find((person) =>
				person.aliases.some((alias) => sameName(alias, name)),
			);
		const personId = known?.id ?? nanoId();
		const voiceConsentAt = new Date();
		if (known) {
			const kept = await tx
				.select({ id: personVoiceUploads.id })
				.from(personVoiceUploads)
				.where(
					and(
						eq(personVoiceUploads.personId, personId),
						ne(personVoiceUploads.status, "failed"),
					),
				);
			if (kept.length >= MAX_UPLOADS) return null;
			await tx
				.update(knownPeople)
				.set({ voiceConsentAt })
				.where(eq(knownPeople.id, personId));
		} else {
			await tx.insert(knownPeople).values({
				id: personId,
				ownerId: ownerId as User.UserId,
				name,
				aliases: [],
				voiceConsentAt,
			});
		}
		const id = nanoId();
		await tx
			.insert(personVoiceUploads)
			.values({ id, personId, status: "processing" });
		return { id, personId };
	});
}

/** False when it may no longer be kept, as when it was forgotten meanwhile. */
export async function finishVoiceUpload(
	id: string,
	result:
		| { voice: Voiceprint }
		| { reason: "short" | "mixed" | "unreadable" | "error" },
): Promise<boolean> {
	const [finished] = await db()
		.update(personVoiceUploads)
		.set(
			"voice" in result
				? {
						status: "ready",
						voiceprint: await encrypt(JSON.stringify(result.voice)),
						voiceModel: VOICE_MODEL,
					}
				: { status: "failed", reason: result.reason },
		)
		.where(
			and(
				eq(personVoiceUploads.id, id),
				eq(personVoiceUploads.status, "processing"),
			),
		);
	return finished.affectedRows > 0;
}

export type RecordedVoice = {
	videoId: string;
	label: string;
	title: string;
	recordedAt: Date;
};

/** Recordings a person's voice was kept from; null for somebody else's. */
export async function listVoices(
	ownerId: string,
	personId: string,
): Promise<RecordedVoice[] | null> {
	const [person] = await db()
		.select({ ownerId: knownPeople.ownerId })
		.from(knownPeople)
		.where(eq(knownPeople.id, personId));
	if (person?.ownerId !== ownerId) return null;
	return db()
		.select({
			videoId: videos.id,
			label: videoSpeakerNames.label,
			title: videos.name,
			recordedAt: videos.createdAt,
		})
		.from(videoSpeakerNames)
		.innerJoin(videos, eq(videos.id, videoSpeakerNames.videoId))
		.where(and(comparable(), eq(videoSpeakerNames.personId, personId)))
		.orderBy(videos.createdAt, videos.id, videoSpeakerNames.label);
}

/** Removes one voice of a person; the name on the recording stays. */
export async function removeVoice(
	ownerId: string,
	personId: string,
	voice: { videoId: string; label: string } | { uploadId: string },
): Promise<boolean> {
	return db().transaction(async (tx) => {
		const [person] = await ownPeople(tx, ownerId, [personId]);
		if (!person) return false;
		if ("uploadId" in voice) {
			const [removed] = await tx
				.delete(personVoiceUploads)
				.where(
					and(
						eq(personVoiceUploads.id, voice.uploadId),
						eq(personVoiceUploads.personId, personId),
					),
				);
			return removed.affectedRows > 0;
		}
		const [removed] = await tx
			.update(videoSpeakerNames)
			.set({ voiceprint: null, voiceModel: REMOVED })
			.where(
				and(
					eq(videoSpeakerNames.videoId, voice.videoId as Video.VideoId),
					eq(videoSpeakerNames.label, voice.label),
					eq(videoSpeakerNames.personId, personId),
				),
			);
		return removed.affectedRows > 0;
	});
}

/** Null when the person is not this user's. The name stays. */
export async function forgetVoice(
	ownerId: string,
	personId: string,
): Promise<string[] | null> {
	return db().transaction(async (tx) => {
		const [person] = await ownPeople(tx, ownerId, [personId]);
		if (!person) return null;
		await tx
			.update(knownPeople)
			.set({ voiceConsentAt: null })
			.where(eq(knownPeople.id, personId));
		await tx
			.update(videoSpeakerNames)
			.set({ voiceprint: null, voiceModel: null })
			.where(eq(videoSpeakerNames.personId, personId));
		await tx
			.delete(personVoiceUploads)
			.where(eq(personVoiceUploads.personId, personId));
		await followPerson(tx, ownerId, person.name, null);
		return [];
	});
}
