import { db } from "@cap/database";
import { videoEdits, videos } from "@cap/database/schema";
import { Storage } from "@cap/web-backend/src/Storage/index";
import type { Video } from "@cap/web-domain";
import { generateText, type UserContent } from "ai";
import { eq } from "drizzle-orm";
import { Option } from "effect";
import { runWithAiProviders } from "@/lib/ai/run";
import {
	CONTEXT_PROMPT,
	combineEvidence,
	type HeardVoice,
	HIGHLIGHT_PROMPT,
	parseContext,
	parseHighlights,
	pickSpeakerFrames,
	type SpeakerFrame,
	type SpeakerHint,
} from "@/lib/speakers/evidence";
import { hearKnownPeople } from "@/lib/speakers/hear";
import { type LabelSpan, labelSpans } from "@/lib/speakers/labels";
import { finishSuggestions } from "@/lib/speakers/store";
import { fetchStorageUrl } from "@/lib/storage-fetch";
import {
	framesIndexKey,
	parseFramesIndex,
	parseVisualTimeline,
	visualTimelineKey,
} from "@/lib/video-qa/artifacts";
import { parseVttCues } from "@/lib/video-qa/transcript";
import { decodeStorageVideo } from "@/lib/video-storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";

interface Payload {
	videoId: string;
	userId: string;
	runId: string;
}

type Inputs = { labels: string[]; frames: SpeakerFrame[]; spans: string };
type Highlights = NonNullable<ReturnType<typeof parseHighlights>>;
type Context = { participants: string[]; hints: SpeakerHint[] };

const REQUEST_TIMEOUT_MS = 3 * 60 * 1000;
const MAX_OUTPUT_TOKENS = 4000;
const MAX_TRANSCRIPT_CHARS = 150_000;
const MAX_SCREEN_CHARS = 20_000;
const MAX_MATERIAL_CHARS = 5_000;

export async function speakerSuggestionsWorkflow({
	videoId,
	userId,
	runId,
}: Payload) {
	"use workflow";

	const inputs = await loadInputs(videoId, userId);
	if (!inputs) {
		await finish(videoId, runId, null);
		return { success: false, message: "Nothing to look at" };
	}
	const { labels, frames } = inputs;
	// Nobody to tell apart: only a remembered voice can name a single speaker.
	const alone = labels.length < 2;
	// Together, because in turn they could outlast the claim on this run.
	const [highlights, context, voices] = await Promise.all([
		alone || frames.length === 0 ? null : readHighlights(videoId, frames),
		alone ? null : readContext(videoId, userId, labels),
		compareVoices(videoId, userId),
	]);
	if (alone && voices.length === 0) {
		await finish(videoId, runId, { suggestions: [], participants: [] });
		return { success: true, message: "One voice" };
	}
	return save(videoId, userId, runId, inputs, highlights, context, voices);
}

async function loadBucket(videoId: string) {
	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	if (!video) return null;
	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);
	const read = async (key: string) =>
		Option.getOrNull(await bucket.getObject(key).pipe(runWorkflowPromise));
	return { video, bucket, read };
}

const transcriptKey = (userId: string, videoId: string) =>
	`${userId}/${videoId}/transcription.vtt`;

const spansOf = (vtt: string | null): LabelSpan[] =>
	vtt ? labelSpans(parseVttCues(vtt)) : [];

async function loadInputs(
	videoId: string,
	userId: string,
): Promise<Inputs | null> {
	"use step";

	const loaded = await loadBucket(videoId);
	if (!loaded) return null;
	const spans = spansOf(await loaded.read(transcriptKey(userId, videoId)));
	if (spans.length === 0) return null;
	// An edit moves the captions but not the frames, so a frame would be read
	// against somebody else's words.
	const [edit] = await db()
		.select({ videoId: videoEdits.videoId })
		.from(videoEdits)
		.where(eq(videoEdits.videoId, videoId as Video.VideoId));
	const index = edit
		? null
		: await loaded.read(framesIndexKey(userId, videoId));
	const frames = index ? parseFramesIndex(index)?.frames : null;
	return {
		labels: [...new Set(spans.map(({ label }) => label))].sort(),
		frames: pickSpeakerFrames(spans, frames ?? []),
		spans: JSON.stringify(spans),
	};
}

async function ask(content: UserContent): Promise<string> {
	return runWithAiProviders("generation", async (selection) => {
		const { text } = await generateText({
			model: selection.model(),
			messages: [{ role: "user", content }],
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			abortSignal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
		return text;
	});
}

// Provider errors can quote the request, which holds names and speech.
const logFailure = (videoId: string, what: string, error: unknown) =>
	console.error(
		`[speakers] ${videoId}: ${what} failed`,
		error instanceof Error ? error.name : "",
	);

async function readHighlights(
	videoId: string,
	frames: SpeakerFrame[],
): Promise<Highlights | null> {
	"use step";

	try {
		const loaded = await loadBucket(videoId);
		if (!loaded) return null;
		const images = await Promise.all(
			frames.map(async ({ key }) => {
				const url = await loaded.bucket
					.getInternalSignedObjectUrl(key)
					.pipe(runWorkflowPromise);
				const response = await fetchStorageUrl(url);
				if (!response.ok) throw new Error(`frame ${response.status}`);
				return new Uint8Array(await response.arrayBuffer());
			}),
		);
		const text = await ask([
			{ type: "text", text: HIGHLIGHT_PROMPT },
			...images.flatMap((image, i) => [
				{ type: "text" as const, text: `Frame ${i + 1}` },
				{ type: "image" as const, image, mediaType: "image/jpeg" },
			]),
		]);
		return parseHighlights(text, frames.length);
	} catch (error) {
		logFailure(videoId, "reading the screen", error);
		return null;
	}
}

async function readContext(
	videoId: string,
	userId: string,
	labels: string[],
): Promise<Context | null> {
	"use step";

	try {
		const loaded = await loadBucket(videoId);
		if (!loaded) return null;
		// Transcription starts this workflow on the light runtime; reading
		// materials needs the full one, so it is loaded only in this step.
		const { loadMaterials } = await import("@/lib/video-materials/materials");
		const [vtt, timelineRaw, materials] = await Promise.all([
			loaded.read(transcriptKey(userId, videoId)),
			loaded.read(visualTimelineKey(userId, videoId)),
			loadMaterials(loaded.bucket, loaded.video),
		]);
		const lines = parseVttCues(vtt ?? "")
			.map((cue) => `[${Math.floor(cue.start)}] ${cue.text}`)
			.join("\n");
		const timeline = timelineRaw ? parseVisualTimeline(timelineRaw) : null;
		const screen = [
			...new Set(timeline?.segments.flatMap((segment) => segment.screenText)),
		].join("\n");
		const documents = materials.map((material) => {
			const text = material.pages.map((page) => page.text).join("\n");
			return `<document>\n${material.name}\n${text.slice(0, MAX_MATERIAL_CHARS)}\n</document>`;
		});
		const text = await ask([
			{
				type: "text",
				text: [
					CONTEXT_PROMPT,
					"Each transcript line starts with its time in seconds.",
					`<transcript>\n${lines.slice(0, MAX_TRANSCRIPT_CHARS)}\n</transcript>`,
					`<screen>\n${screen.slice(0, MAX_SCREEN_CHARS)}\n</screen>`,
					...documents,
				].join("\n\n"),
			},
		]);
		return parseContext(text, labels);
	} catch (error) {
		logFailure(videoId, "reading the conversation", error);
		return null;
	}
}

// Compared inside the step: what a step returns is recorded, and a voice must
// not be.
async function compareVoices(
	videoId: string,
	userId: string,
): Promise<HeardVoice[]> {
	"use step";

	try {
		return (await hearKnownPeople(videoId, userId)) ?? [];
	} catch (error) {
		logFailure(videoId, "comparing voices", error);
		return [];
	}
}

async function finish(
	videoId: string,
	runId: string,
	result: Parameters<typeof finishSuggestions>[2],
): Promise<void> {
	"use step";

	await finishSuggestions(videoId, runId, result);
}

async function save(
	videoId: string,
	userId: string,
	runId: string,
	inputs: Inputs,
	highlights: Highlights | null,
	context: Context | null,
	voices: HeardVoice[],
) {
	"use step";

	const loaded = await loadBucket(videoId);
	const spans = loaded
		? spansOf(await loaded.read(transcriptKey(userId, videoId)))
		: [];
	// The speakers changed while we were looking, and a newer run may already
	// be under way: leave its state alone.
	if (JSON.stringify(spans) !== inputs.spans) {
		return { success: false, message: "The transcript changed" };
	}
	if (!highlights && !context && voices.length === 0) {
		await finishSuggestions(videoId, runId, null);
		return { success: false, message: "No evidence could be read" };
	}
	const suggestions = combineEvidence({
		frames: highlights ? inputs.frames : [],
		marked: highlights?.marked ?? [],
		hints: context?.hints ?? [],
		rooms: highlights?.rooms ?? [],
		labels: inputs.labels,
		voices,
		participants: highlights?.participants ?? [],
	});
	await finishSuggestions(videoId, runId, {
		suggestions,
		participants: [
			...new Set([
				...(highlights?.participants ?? []),
				...(context?.participants ?? []),
			]),
		].filter((name) => !highlights?.rooms.includes(name)),
	});
	console.log(
		`[speakers] ${videoId}: ${inputs.labels.length} labels, ${inputs.frames.length} frames, ${voices.length} known voices, ${suggestions.length} suggestions`,
	);
	return { success: true, message: `${suggestions.length} suggestions` };
}
