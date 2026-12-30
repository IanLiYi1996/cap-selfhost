import type { SpeakerSuggestion } from "@cap/database/schema";
import type { HeardVoice } from "@/lib/speakers/evidence";
import { hearKnownPeople } from "@/lib/speakers/hear";
import {
	advanceSearch,
	claimComparison,
	finishSuggestions,
	loadSpeakerNames,
	loadSuggestions,
} from "@/lib/speakers/store";

// Each is a task of its own on AWS.
const AT_ONCE = 4;

/** Listens to recordings again, for people remembered since. */
export async function identifyPeopleWorkflow({
	userId,
	videoIds,
	searchId,
}: {
	userId: string;
	videoIds: string[];
	searchId: string;
}) {
	"use workflow";

	let found = 0;
	for (let i = 0; i < videoIds.length; i += AT_ONCE) {
		const counts = await Promise.all(
			videoIds
				.slice(i, i + AT_ONCE)
				.map((videoId) => listenAgain(videoId, userId, searchId)),
		);
		found += counts.reduce((total, count) => total + count, 0);
	}
	return { found };
}

const isOnly = (
	{ evidence }: SpeakerSuggestion,
	only: SpeakerSuggestion["evidence"][number]["kind"],
) => evidence.every(({ kind }) => kind === only);

function withHeard(
	known: SpeakerSuggestion[],
	heard: HeardVoice[],
): SpeakerSuggestion[] {
	// What was only heard before is heard again now, or no longer known.
	const kept = known.filter((suggestion) => !isOnly(suggestion, "voice"));
	const news = heard.filter(({ label, level }) => {
		const seen = kept.find((suggestion) => suggestion.label === label);
		return !seen || (level === "likely" && isOnly(seen, "conversation"));
	});
	return [
		...kept.filter(({ label }) => !news.some((voice) => voice.label === label)),
		...news.map(
			({ label, level, name, at }): SpeakerSuggestion => ({
				label,
				level,
				candidates: [name],
				evidence: [{ kind: "voice", at }],
			}),
		),
	].sort((a, b) => a.label.localeCompare(b.label));
}

const logFailure = (videoId: string, what: string, error: unknown) =>
	console.error(
		`[speakers] ${videoId}: ${what} failed`,
		error instanceof Error ? error.name : "",
	);

// Never throws: the others go on, and a database error holds names.
async function listenAgain(
	videoId: string,
	userId: string,
	searchId: string,
): Promise<number> {
	"use step";

	let found = 0;
	try {
		found = await listen(videoId, userId);
	} catch (error) {
		logFailure(videoId, "listening again", error);
	}
	try {
		await advanceSearch(userId, searchId);
	} catch (error) {
		logFailure(videoId, "counting down", error);
	}
	return found;
}

async function listen(videoId: string, userId: string): Promise<number> {
	// Claimed only now, so that a new run of the recording is not kept waiting
	// by all those before it. Whoever has it listens too.
	const runId = await claimComparison(videoId);
	if (!runId) return 0;
	const run = await loadSuggestions(videoId);
	const before = {
		suggestions: run?.suggestions ?? [],
		participants: run?.participants ?? [],
	};
	let heard: HeardVoice[] | null = null;
	try {
		const names = await loadSpeakerNames(videoId);
		heard = await hearKnownPeople(
			videoId,
			userId,
			(label) => !Object.hasOwn(names, label),
		);
	} catch (error) {
		logFailure(videoId, "listening again", error);
	}
	await finishSuggestions(videoId, runId, {
		...before,
		suggestions: heard
			? withHeard(before.suggestions, heard)
			: before.suggestions,
	});
	console.log(
		`[speakers] ${videoId}: heard ${heard?.length ?? 0} known people`,
	);
	return heard?.length ?? 0;
}
