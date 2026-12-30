import { db } from "@cap/database";
import { videos } from "@cap/database/schema";
import type { Video } from "@cap/web-domain";
import { eq } from "drizzle-orm";
import { start } from "workflow/api";
import { isAiConfigured } from "@/lib/ai/provider";
import {
	claimSuggestions,
	endSearch,
	finishSuggestions,
	recordingsToCompare,
	startSearch,
} from "@/lib/speakers/store";
import { hasVoices, voicesToSample } from "@/lib/speakers/voice-store";
import { voicesAvailable, voicesConfigured } from "@/lib/speakers/voice-task";
import { identifyPeopleWorkflow } from "@/workflows/identify-people";
import { speakerSuggestionsWorkflow } from "@/workflows/speaker-suggestions";
import { voiceSamplesWorkflow } from "@/workflows/voice-samples";

const logStart = (videoId: string, error: unknown) =>
	console.error(
		`[speakers] ${videoId}: could not start`,
		error instanceof Error ? error.name : "",
	);

/** Never throws: suggestions are an extra, names can always be typed. */
export async function queueSpeakerSuggestions(
	videoId: string,
): Promise<"started" | "running" | "unavailable"> {
	let runId: string | null = null;
	try {
		if (!isAiConfigured()) return "unavailable";
		const [video] = await db()
			.select()
			.from(videos)
			.where(eq(videos.id, videoId as Video.VideoId));
		if (
			!video ||
			video.isScreenshot ||
			video.transcriptionStatus !== "COMPLETE"
		) {
			return "unavailable";
		}
		runId = await claimSuggestions(videoId);
		if (!runId) return "running";
		await start(speakerSuggestionsWorkflow, [
			{ videoId, userId: video.ownerId, runId },
		]);
		return "started";
	} catch (error) {
		logStart(videoId, error);
		if (runId) await finishSuggestions(videoId, runId, null).catch(() => {});
		return "unavailable";
	}
}

/** Never throws: the names are saved, the voices are an extra. */
export async function queueVoiceSamples(
	video: typeof videos.$inferSelect,
): Promise<void> {
	try {
		if (!voicesAvailable(video)) return;
		if ((await voicesToSample(video.id)).length === 0) return;
		await start(voiceSamplesWorkflow, [{ videoId: video.id }]);
	} catch (error) {
		logStart(video.id, error);
	}
}

/**
 * Listens to all of a user's recordings for people whose voice is known.
 * Returns how many there are, or null while that is already being done.
 */
export async function queueIdentifyPeople(
	userId: string,
): Promise<number | null> {
	if (!voicesConfigured() || !(await hasVoices(userId))) return 0;
	const videoIds = await recordingsToCompare(userId);
	if (videoIds.length === 0) return 0;
	const searchId = await startSearch(userId, videoIds.length);
	if (!searchId) return null;
	try {
		await start(identifyPeopleWorkflow, [{ userId, videoIds, searchId }]);
	} catch (error) {
		await endSearch(userId, searchId);
		throw error;
	}
	return videoIds.length;
}
