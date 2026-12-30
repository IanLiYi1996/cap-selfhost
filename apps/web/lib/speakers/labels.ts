import type { TranscriptCue } from "@/lib/video-qa/transcript";

/** Transcript label ("A") to the name its owner confirmed. */
export type SpeakerNames = Record<string, string>;

/** Seconds during which one label speaks. */
export type LabelSpan = { label: string; start: number; end: number };

/** For every prompt that contains a transcript with confirmed names. */
export const CONFIRMED_NAMES_NOTE =
	'Some transcript lines start with a person\'s name and a colon, such as "Zhang San:". The recording\'s owner confirmed those names, so attribute statements, decisions and action items to them by name. Lines starting "Speaker A:" have no confirmed name: keep that label and never guess who it is.';

const LABEL = "[A-Z][A-Za-z0-9]*";
const LABEL_PREFIX = new RegExp(`^Speaker (${LABEL}): `);
const LABEL_IN_TEXT = new RegExp(`\\bSpeaker (${LABEL})(?![A-Za-z0-9])`, "g");
const MAX_NAME_LENGTH = 80;
const MIN_OVERLAP = 0.9;

export function parseSpeakerName(input: unknown): string | null {
	if (typeof input !== "string" || /[\r\n]/.test(input)) return null;
	const name = input.trim().replace(/\s+/g, " ");
	if (!name || name.length > MAX_NAME_LENGTH) return null;
	if (/[:：<>]|-->/.test(name)) return null;
	return new RegExp(`^Speaker ${LABEL}$`, "i").test(name) ? null : name;
}

/** Case and spacing aside. */
export const sameName = (a: string, b: string): boolean => {
	const plain = (name: string) =>
		name.trim().replace(/\s+/g, " ").toLowerCase();
	return plain(a) === plain(b);
};

const milliseconds = (time: string) =>
	Math.round(
		time.split(":").reduce((total, part) => total * 60 + Number(part), 0) *
			1000,
	);

/** Runs `change` on the first text line of every cue. */
function mapCueOpenings(
	vtt: string,
	change: (line: string, start: string) => string,
): string {
	let start: string | null = null;
	return vtt
		.split("\n")
		.map((line, index) => {
			const timing = line.match(/^\s*([\d:.]+)\s+-->/);
			if (timing?.[1]) {
				start = timing[1];
				return line;
			}
			if (start === null && index > 0) return line;
			const changed = change(line, start ?? "");
			start = null;
			return changed;
		})
		.join("\n");
}

export function nameSpeakers(vtt: string, names: SpeakerNames): string {
	if (Object.keys(names).length === 0) return vtt;
	return mapCueOpenings(vtt, (line) =>
		line.replace(LABEL_PREFIX, (prefix, label: string) =>
			Object.hasOwn(names, label) ? `${names[label]}: ` : prefix,
		),
	);
}

/**
 * Undoes `nameSpeakers` on an edited transcript, so names never end up in the
 * stored one. `raw` is the stored transcript the edit started from.
 */
export function restoreSpeakerLabels(
	edited: string,
	raw: string,
	names: SpeakerNames,
): string {
	const entries = Object.entries(names);
	if (entries.length === 0) return edited;
	const rawAt = new Map<number, string>();
	const labelled: { label: string; at: number }[] = [];
	mapCueOpenings(raw, (line, start) => {
		const at = milliseconds(start);
		rawAt.set(at, line);
		const label = line.match(LABEL_PREFIX)?.[1];
		if (label) labelled.push({ label, at });
		return line;
	});
	return mapCueOpenings(edited, (line, start) => {
		const at = milliseconds(start);
		const owners = entries.filter(([, name]) => line.startsWith(`${name}: `));
		const [owner] = owners;
		// Somebody said it: it was there before any name was shown.
		if (!owner || rawAt.get(at)?.startsWith(`${owner[1]}: `)) return line;
		let label = owner[0];
		let nearest = Number.POSITIVE_INFINITY;
		for (const cue of labelled) {
			const distance = Math.abs(cue.at - at);
			if (
				distance < nearest &&
				owners.some(([candidate]) => candidate === cue.label)
			) {
				nearest = distance;
				label = cue.label;
			}
		}
		return `Speaker ${label}: ${line.slice(owner[1].length + 2)}`;
	});
}

function addSpan(
	spans: LabelSpan[],
	label: string,
	start: number,
	end: number,
) {
	const last = spans.at(-1);
	if (last?.label === label) last.end = Math.max(last.end, end);
	else spans.push({ label, start, end });
}

/** A label is written only when the speaker changes, so it carries on. */
export function labelledCues(cues: TranscriptCue[]): LabelSpan[] {
	let label: string | null = null;
	return cues.flatMap(({ text, start, end }) => {
		label = text.match(LABEL_PREFIX)?.[1] ?? label;
		return label ? [{ label, start, end }] : [];
	});
}

/** Turns between speakers; a turn includes the pauses in it. */
export function labelSpans(cues: TranscriptCue[]): LabelSpan[] {
	const spans: LabelSpan[] = [];
	for (const { label, start, end } of labelledCues(cues)) {
		addSpan(spans, label, start, end);
	}
	return spans;
}

export function spansFromWords(
	words: { speaker: string | null; startMs: number; endMs: number }[],
): LabelSpan[] {
	const spans: LabelSpan[] = [];
	for (const { speaker, startMs, endMs } of words) {
		if (speaker) addSpan(spans, speaker, startMs / 1000, endMs / 1000);
	}
	return spans;
}

const talkTime = (spans: LabelSpan[]) => {
	const totals = new Map<string, number>();
	for (const { label, start, end } of spans) {
		totals.set(label, (totals.get(label) ?? 0) + Math.max(0, end - start));
	}
	return totals;
};

/**
 * Which label means the same person after a transcript was replaced. A label
 * without a clear counterpart is left out.
 */
export function matchLabels(
	before: LabelSpan[],
	after: LabelSpan[],
): Record<string, string> {
	const totals = { before: talkTime(before), after: talkTime(after) };
	const shared = new Map<string, Map<string, number>>();
	for (const old of before) {
		for (const next of after) {
			const overlap =
				Math.min(old.end, next.end) - Math.max(old.start, next.start);
			if (overlap <= 0) continue;
			const row = shared.get(old.label) ?? new Map<string, number>();
			row.set(next.label, (row.get(next.label) ?? 0) + overlap);
			shared.set(old.label, row);
		}
	}
	const matches: Record<string, string> = {};
	for (const [label, row] of shared) {
		for (const [next, overlap] of row) {
			const needed =
				MIN_OVERLAP *
				Math.max(totals.before.get(label) ?? 0, totals.after.get(next) ?? 0);
			if (overlap >= needed - 1e-6) matches[label] = next;
		}
	}
	return matches;
}

export function replaceLabelsInText(text: string, names: SpeakerNames): string {
	return text.replace(LABEL_IN_TEXT, (match, label: string) =>
		Object.hasOwn(names, label) ? (names[label] ?? match) : match,
	);
}

const LATIN = /[\p{Script=Latin}\p{N}]/u;
const escapePattern = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Follows a change of names in text a person wrote. A name that two labels
 * shared, or that is part of another one, could mean either and is left.
 */
export function updateNamesInText(
	text: string,
	before: SpeakerNames,
	after: SpeakerNames,
): string {
	const known = [...Object.values(before), ...Object.values(after)];
	const changes = new Map<string, string>();
	for (const [label, name] of Object.entries(before)) {
		const next = after[label] ?? `Speaker ${label}`;
		const clear = known.every(
			(other) => other === name || !other.includes(name),
		);
		const shared = Object.values(before).filter((other) => other === name);
		if (next !== name && clear && shared.length === 1) changes.set(name, next);
	}
	const patterns = [...changes.keys()].map((name) => {
		const from = LATIN.test(name.at(0) ?? "") ? "(?<![\\p{L}\\p{N}])" : "";
		const to = LATIN.test(name.at(-1) ?? "") ? "(?![\\p{L}\\p{N}])" : "";
		return `${from}${escapePattern(name)}${to}`;
	});
	const renamed =
		patterns.length === 0
			? text
			: text.replace(
					new RegExp(patterns.join("|"), "gu"),
					(name) => changes.get(name) ?? name,
				);
	const added = Object.fromEntries(
		Object.entries(after).filter(([label]) => !Object.hasOwn(before, label)),
	);
	return replaceLabelsInText(renamed, added);
}
