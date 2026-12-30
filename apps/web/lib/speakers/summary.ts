import { db } from "@cap/database";
import { users, videos } from "@cap/database/schema";
import type { VideoMetadata } from "@cap/database/types";
import type { User, Video } from "@cap/web-domain";
import { and, eq, sql } from "drizzle-orm";
import { isAiConfigured } from "@/lib/ai/provider";
import { currentAiStatus } from "@/lib/ai-generation-status";
import { startAiGeneration } from "@/lib/generate-ai";
import { type SpeakerNames, updateNamesInText } from "@/lib/speakers/labels";
import { isAiGenerationEnabled } from "@/utils/flags";

export type SummaryUpdate =
	| "updating"
	| "kept"
	| "busy"
	| "limited"
	| "unavailable";

type NameChange = { names: SpeakerNames; before: SpeakerNames };

const MAX_WRITE_ATTEMPTS = 3;

async function readVideo(videoId: string) {
	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	return video
		? { video, metadata: (video.metadata as VideoMetadata | null) ?? {} }
		: null;
}

async function canGenerate(ownerId: string) {
	if (!isAiConfigured()) return false;
	const [owner] = await db()
		.select({
			email: users.email,
			stripeSubscriptionStatus: users.stripeSubscriptionStatus,
			thirdPartyStripeSubscriptionId: users.thirdPartyStripeSubscriptionId,
		})
		.from(users)
		.where(eq(users.id, ownerId as User.UserId));
	return owner ? isAiGenerationEnabled(owner) : false;
}

async function updateText(
	videoId: string,
	{ names, before }: NameChange,
	fields: { summary: boolean; chapters: boolean },
) {
	for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt++) {
		const loaded = await readVideo(videoId);
		if (!loaded) return;
		const { video, metadata } = loaded;
		const summary =
			fields.summary && metadata.summary
				? updateNamesInText(metadata.summary, before, names)
				: metadata.summary;
		const chapters =
			fields.chapters && metadata.chapters
				? metadata.chapters.map((chapter) => ({
						...chapter,
						title: updateNamesInText(chapter.title, before, names),
					}))
				: metadata.chapters;
		const summaryChanged = summary !== metadata.summary;
		const chaptersChanged =
			JSON.stringify(chapters) !== JSON.stringify(metadata.chapters);
		if (!summaryChanged && !chaptersChanged) return;
		let next = sql`${videos.metadata}`;
		if (summaryChanged) {
			next = sql`JSON_SET(${next}, '$.summary', ${summary})`;
		}
		if (chaptersChanged) {
			next = sql`JSON_SET(${next}, '$.chapters', CAST(${JSON.stringify(chapters)} AS JSON))`;
		}
		// Only when nothing else changed it since, so no edit is overwritten.
		const [result] = await db()
			.update(videos)
			.set({ metadata: next })
			.where(
				and(eq(videos.id, video.id), eq(videos.updatedAt, video.updatedAt)),
			);
		if (result.affectedRows > 0) return;
	}
	throw new Error("The summary kept changing");
}

/**
 * Brings a finished summary in line with newly confirmed names: written again,
 * unless a person edited it, in which case only the names in it change.
 */
export async function updateSummaryForNames(
	{ id, ownerId }: { id: string; ownerId: string },
	change: NameChange & { mayGenerate: () => Promise<boolean> },
): Promise<SummaryUpdate> {
	const loaded = await readVideo(id);
	if (!loaded) return "unavailable";
	const { metadata } = loaded;
	const status = currentAiStatus(loaded.video);
	if (status === "QUEUED" || status === "PROCESSING") return "busy";

	if (metadata.summaryManuallyEdited) {
		await updateText(id, change, { summary: true, chapters: true });
		return "kept";
	}
	if (!(await canGenerate(ownerId))) {
		await updateText(id, change, { summary: true, chapters: true });
		return "unavailable";
	}
	if (metadata.chaptersManuallyEdited) {
		await updateText(id, change, { summary: false, chapters: true });
	}
	if (!(await change.mayGenerate())) return "limited";
	const started = await startAiGeneration(id as Video.VideoId, ownerId, {
		regenerate: true,
	});
	return started.success ? "updating" : "unavailable";
}
