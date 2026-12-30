import { createHash } from "node:crypto";
import { db } from "@cap/database";
import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import { videos } from "@cap/database/schema";
import { Storage } from "@cap/web-backend";
import type { Video } from "@cap/web-domain";
import { eq } from "drizzle-orm";
import { Option } from "effect";
import { revalidatePath } from "next/cache";
import { isAiConfigured } from "@/lib/ai/provider";
import { queueKnowledgeIndex } from "@/lib/knowledge/queue";
import {
	PROCESSING_RETRY_RATE_MESSAGE,
	processingRetryLimited,
} from "@/lib/processing-retry-limit";
import {
	type LabelSpan,
	labelSpans,
	parseSpeakerName,
	type SpeakerNames,
} from "@/lib/speakers/labels";
import {
	queueSpeakerSuggestions,
	queueVoiceSamples,
} from "@/lib/speakers/queue";
import {
	listPeople,
	loadSpeakerNames,
	loadSuggestions,
	saveSpeakerNames,
} from "@/lib/speakers/store";
import { updateSummaryForNames } from "@/lib/speakers/summary";
import { deleteTranslations } from "@/lib/speakers/transcript";
import { voicesToSample } from "@/lib/speakers/voice-store";
import { voicesAvailable } from "@/lib/speakers/voice-task";
import { pickWindows } from "@/lib/speakers/voices";
import { parseVttCues } from "@/lib/video-qa/transcript";
import { decodeStorageVideo } from "@/lib/video-storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ videoId: string }> };
type NameEntry = { name: string; screenName?: string } | null;

const reply = (body: unknown, status = 200) =>
	Response.json(body, {
		status,
		headers: { "Cache-Control": "no-store" },
	});

/** Names, suggestions and known people are the owner's alone. */
async function ownVideo(request: Request, props: Props) {
	const user = isCrossSiteCookieWrite(request) ? null : await getCurrentUser();
	if (!user) return { response: reply({ error: "Sign in first." }, 401) };
	const { videoId } = await props.params;
	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	if (!video || video.ownerId !== user.id) {
		return { response: reply({ error: "Video not found." }, 404) };
	}
	return { user, video };
}

async function readSpans(video: typeof videos.$inferSelect) {
	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);
	const vtt =
		video.transcriptionStatus === "COMPLETE"
			? await bucket
					.getObject(`${video.ownerId}/${video.id}/transcription.vtt`)
					.pipe(runWorkflowPromise)
			: Option.none<string>();
	const cues = Option.isSome(vtt) ? parseVttCues(vtt.value) : [];
	return { bucket, cues, spans: labelSpans(cues) };
}

/** Which stretches each label has: names only fit the labels they were
 * chosen for. */
const versionOf = (spans: LabelSpan[]) =>
	createHash("sha256").update(JSON.stringify(spans)).digest("hex").slice(0, 16);

// Database errors quote their parameters, which are names here.
const logFailure = (videoId: string, what: string, error: unknown) =>
	console.error(
		`[speakers] ${videoId}: ${what}`,
		error instanceof Error ? error.name : "",
	);

const changed = () =>
	reply({ error: "The transcript changed. Check the speakers again." }, 409);

function voices(spans: LabelSpan[]) {
	const byLabel = new Map<string, LabelSpan[]>();
	for (const span of spans) {
		byLabel.set(span.label, [...(byLabel.get(span.label) ?? []), span]);
	}
	const length = ({ start, end }: LabelSpan) => end - start;
	const talk = (own: LabelSpan[]) =>
		own.reduce((total, span) => total + length(span), 0);
	const total = talk(spans) || 1;
	return [...byLabel]
		.map(([label, own]) => ({
			label,
			share: talk(own) / total,
			sampleAt: own.reduce((best, span) =>
				length(span) > length(best) ? span : best,
			).start,
		}))
		.sort((a, b) => b.share - a.share);
}

export async function GET(request: Request, props: Props) {
	const owned = await ownVideo(request, props);
	if (owned.response) return owned.response;
	const { user, video } = owned;
	const available = voicesAvailable(video);
	const [{ cues, spans }, wanted, names, run, people] = await Promise.all([
		readSpans(video),
		available ? voicesToSample(video.id) : [],
		loadSpeakerNames(video.id),
		loadSuggestions(video.id),
		listPeople(user.id),
	]);
	const speakers = voices(spans);
	const audible = available ? pickWindows(cues) : {};
	const voiceOf = (label: string) => {
		if (!available) return null;
		if (!Object.hasOwn(audible, label)) return "short";
		return wanted.some((sample) => sample.label === label) ? "missing" : null;
	};
	return reply({
		speakers: speakers.map((voice) => ({
			...voice,
			name: names[voice.label] ?? null,
			voice: voiceOf(voice.label),
		})),
		suggestions: run?.suggestions ?? [],
		participants: run?.participants ?? [],
		people: people.map((person) => person.name),
		status: run?.status ?? "none",
		voice: {
			available,
			remembered: available
				? people
						.filter((person) => person.remembered)
						.flatMap(({ name, aliases }) => [name, ...aliases])
				: [],
		},
		canSuggest:
			isAiConfigured() &&
			(speakers.length >= 2 ||
				(speakers.length === 1 &&
					available &&
					people.some(
						({ voices, uploads }) =>
							voices > 0 || uploads.some(({ status }) => status === "ready"),
					))),
		version: versionOf(spans),
	});
}

function parseNames(
	input: unknown,
	labels: Set<string>,
): Record<string, NameEntry> | null {
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return null;
	}
	const names: Record<string, NameEntry> = {};
	for (const [label, value] of Object.entries(input)) {
		if (!labels.has(label)) return null;
		if (value === null) {
			names[label] = null;
			continue;
		}
		const name = parseSpeakerName(value?.name);
		if (!name) return null;
		const screenName = parseSpeakerName(value.screenName);
		names[label] = screenName ? { name, screenName } : { name };
	}
	return names;
}

/** Whose voice to keep, by label: each needs a name, old or new. */
function parseRemember(
	input: unknown,
	named: Record<string, unknown>,
): Record<string, string> | null {
	if (input === undefined) return {};
	if (typeof input !== "object" || input === null || Array.isArray(input)) {
		return null;
	}
	return Object.entries(input).every(
		([label, name]) =>
			typeof name === "string" && Object.hasOwn(named, label) && named[label],
	)
		? (input as Record<string, string>)
		: null;
}

export async function PUT(request: Request, props: Props) {
	const owned = await ownVideo(request, props);
	if (owned.response) return owned.response;
	const { video } = owned;
	const body = (await request.json().catch(() => null)) as {
		names?: unknown;
		remember?: unknown;
		version?: unknown;
	} | null;
	const { bucket, spans } = await readSpans(video);
	const names = parseNames(
		body?.names,
		new Set(spans.map(({ label }) => label)),
	);
	const before = await loadSpeakerNames(video.id);
	const remember = parseRemember(body?.remember, { ...before, ...names });
	if (
		!names ||
		!remember ||
		Object.keys({ ...names, ...remember }).length === 0
	) {
		return reply({ error: "Enter a valid name." }, 422);
	}
	if (Object.keys(remember).length > 0 && !voicesAvailable(video)) {
		return reply({ error: "Voices cannot be remembered here." }, 422);
	}

	const { version } = body ?? {};
	if (version !== versionOf(spans)) return changed();

	const saved = await saveSpeakerNames(
		video,
		names,
		async () => version === versionOf((await readSpans(video)).spans),
		remember,
	);
	if (!saved) return changed();
	await queueVoiceSamples(video);
	const labels = new Set([...Object.keys(before), ...Object.keys(saved)]);
	if ([...labels].every((label) => before[label] === saved[label])) {
		return reply({ names: saved, summary: "unavailable" });
	}

	// The names are saved; from here on a failure only leaves copies behind.
	await deleteTranslations(bucket, video).catch((error: unknown) =>
		logFailure(video.id, "old copies were kept", error),
	);
	await queueKnowledgeIndex(video.id);
	const summary = await updateSummary(request, owned, saved, before);
	revalidatePath(`/s/${video.id}`);
	return reply({ names: saved, summary });
}

async function updateSummary(
	request: Request,
	{ user, video }: { user: { id: string }; video: typeof videos.$inferSelect },
	names: SpeakerNames,
	before: SpeakerNames,
) {
	try {
		return await updateSummaryForNames(video, {
			names,
			before,
			mayGenerate: async () =>
				!(await processingRetryLimited(user.id, request.headers)),
		});
	} catch (error) {
		logFailure(video.id, "the summary was not updated", error);
		return "limited";
	}
}

export async function POST(request: Request, props: Props) {
	const owned = await ownVideo(request, props);
	if (owned.response) return owned.response;
	const body = (await request.json().catch(() => null)) as {
		update?: unknown;
	} | null;
	if (body?.update === "summary") {
		const names = await loadSpeakerNames(owned.video.id);
		const summary = await updateSummary(request, owned, names, {});
		revalidatePath(`/s/${owned.video.id}`);
		return reply({ summary });
	}
	if (await processingRetryLimited(owned.user.id, request.headers)) {
		return reply({ error: PROCESSING_RETRY_RATE_MESSAGE }, 429);
	}
	if (body?.update === "voices") {
		await queueVoiceSamples(owned.video);
		return reply({ ok: true });
	}
	return reply({ status: await queueSpeakerSuggestions(owned.video.id) });
}
