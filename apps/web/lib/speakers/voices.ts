import { type LabelSpan, labelledCues } from "@/lib/speakers/labels";
import type { TranscriptCue } from "@/lib/video-qa/transcript";

/** The average voice of one label in one recording. */
export type Voiceprint = number[];

// Part of every stored voice: change it with the model, the way windows are
// chosen, or anything else that makes old and new voices incomparable.
export const VOICE_MODEL = "wespeaker-resnet152-lm/1";

/** Whom a label sounds like. Never holds the voice itself. */
export type VoiceMatch = {
	label: string;
	name: string;
	aliases: string[];
	level: "likely" | "maybe";
};

// Set by a blind test on real meetings: see the voiceprint design document.
// Colleagues with similar voices reached 0.63, the right person 0.68 and up.
const LIKELY = 0.655;
const MAYBE = 0.55;
const MARGIN = 0.05;

const WINDOW_SECONDS = 3;
const LEAD_SECONDS = 0.1;
const PAUSE_SECONDS = 0.6;
const MIN_WINDOWS = 4;
const MAX_WINDOWS = 40;

function spokenTurns(cues: TranscriptCue[]): LabelSpan[] {
	const turns: LabelSpan[] = [];
	for (const { label, start, end } of labelledCues(cues)) {
		const last = turns.at(-1);
		if (last?.label === label && start - last.end < PAUSE_SECONDS) {
			last.end = Math.max(last.end, end);
		} else {
			turns.push({ label, start, end });
		}
	}
	return turns;
}

/** Where only this label speaks, as start times of three-second windows. */
export function pickWindows(
	cues: TranscriptCue[],
	labels?: string[],
): Record<string, number[]> {
	const turns = spokenTurns(cues);
	const windows = new Map<string, number[]>();
	for (const { label, start, end } of turns) {
		if (labels && !labels.includes(label)) continue;
		const others = turns.filter(
			(turn) => turn.label !== label && turn.start < end && turn.end > start,
		);
		for (
			let at = start + LEAD_SECONDS;
			at + WINDOW_SECONDS <= end;
			at += WINDOW_SECONDS
		) {
			if (
				others.some((turn) => turn.start < at + WINDOW_SECONDS && turn.end > at)
			) {
				continue;
			}
			windows.set(label, [
				...(windows.get(label) ?? []),
				Number(at.toFixed(3)),
			]);
		}
	}
	return Object.fromEntries(
		[...windows]
			.filter(([, starts]) => starts.length >= MIN_WINDOWS)
			.map(([label, starts]) => [
				label,
				starts.length <= MAX_WINDOWS
					? starts
					: Array.from(
							{ length: MAX_WINDOWS },
							(_, i) =>
								starts[
									Math.round((i * (starts.length - 1)) / (MAX_WINDOWS - 1))
								] as number,
						),
			]),
	);
}

const dot = (a: Voiceprint, b: Voiceprint) =>
	a.reduce((total, value, i) => total + value * (b[i] ?? 0), 0);

function average(voices: Voiceprint[]): Voiceprint {
	const sum = (voices[0] ?? []).map((_, i) =>
		voices.reduce((total, voice) => total + (voice[i] ?? 0), 0),
	);
	const length = Math.sqrt(dot(sum, sum)) || 1;
	return sum.map((value) => value / length);
}

export function matchVoices(
	voices: Record<string, Voiceprint>,
	people: { name: string; aliases: string[]; samples: Voiceprint[] }[],
): VoiceMatch[] {
	return Object.entries(voices).flatMap(([label, voice]): VoiceMatch[] => {
		const [best, second] = people
			.flatMap(({ name, aliases, samples }) => {
				const own = samples.filter((sample) => sample.length === voice.length);
				return own.length > 0
					? [{ name, aliases, score: dot(voice, average(own)) }]
					: [];
			})
			.sort((a, b) => b.score - a.score);
		if (!best || best.score < MAYBE) return [];
		const clear = best.score - (second?.score ?? 0) >= MARGIN;
		return [
			{
				label,
				name: best.name,
				aliases: best.aliases,
				level: best.score >= LIKELY && clear ? "likely" : "maybe",
			},
		];
	});
}
