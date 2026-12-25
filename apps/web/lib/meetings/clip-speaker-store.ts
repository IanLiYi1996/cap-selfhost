import { createHash } from "node:crypto";
import {
	GetObjectCommand,
	NoSuchKey,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { serverEnv } from "@cap/env";
import type { ClipSpeakers } from "@/lib/meetings/clip-speakers";

/**
 * A meeting track's speaker samples, kept in the system bucket under a hash
 * of user and session (the desktop app's session names carry the note id).
 * The bucket's lifecycle rule removes them after a week. Clips of one track
 * arrive one at a time, so the last writer is the only writer.
 */

const PREFIX = "system/meeting-speakers";
const CACHE_LIMIT = 50;
const cache = new Map<string, ClipSpeakers>();

const keyFor = (userId: string, session: string) =>
	`${PREFIX}/${createHash("sha256").update(`${userId}\n${session}`).digest("hex")}.json`;

const client = () => new S3Client({ region: serverEnv().CAP_AWS_REGION });

export async function loadClipSpeakers(
	userId: string,
	session: string,
): Promise<ClipSpeakers> {
	const key = keyFor(userId, session);
	const cached = cache.get(key);
	if (cached) return cached;
	try {
		const object = await client().send(
			new GetObjectCommand({ Bucket: serverEnv().CAP_AWS_BUCKET, Key: key }),
		);
		const stored = JSON.parse(
			(await object.Body?.transformToString()) ?? "",
		) as {
			samples?: { letter: string; pcm: string }[];
		};
		return {
			samples: (stored.samples ?? []).map((sample) => ({
				letter: sample.letter,
				pcm: Buffer.from(sample.pcm, "base64"),
			})),
		};
	} catch (error) {
		if (error instanceof NoSuchKey) return { samples: [] };
		throw error;
	}
}

export async function saveClipSpeakers(
	userId: string,
	session: string,
	speakers: ClipSpeakers,
) {
	const key = keyFor(userId, session);
	cache.delete(key);
	cache.set(key, speakers);
	if (cache.size > CACHE_LIMIT) {
		const oldest = cache.keys().next().value;
		if (oldest) cache.delete(oldest);
	}
	await client().send(
		new PutObjectCommand({
			Bucket: serverEnv().CAP_AWS_BUCKET,
			Key: key,
			Body: JSON.stringify({
				samples: speakers.samples.map((sample) => ({
					letter: sample.letter,
					pcm: sample.pcm.toString("base64"),
				})),
			}),
			ContentType: "application/json",
		}),
	);
}
