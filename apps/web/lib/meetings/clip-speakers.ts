import type { SyncItem } from "@aws-sdk/client-transcribe";

/**
 * Speaker letters that hold for a whole meeting track although Transcribe
 * labels each clip on its own. The server keeps a few seconds of every
 * speaker it has met in the track; each new clip goes to Transcribe after
 * those samples, so one diarization hears the earlier voices and the clip
 * together. A clip label that also covers a sample is that speaker; any
 * other label is someone new, whose voice is sampled from the clip. The same
 * re-diarization matched a 90-minute meeting's chunks to the batch job's
 * four speakers.
 */

export const SAMPLE_RATE = 16_000;
const BYTES_PER_SAMPLE = 2;
export const GAP_SECONDS = 1;
const SAMPLE_MAX_SECONDS = 6;
const SAMPLE_MIN_SECONDS = 3;
export const MAX_SPEAKERS = 8;

export interface SpeakerSample {
	/** "A", "B", ... */
	letter: string;
	/** 16 kHz mono s16le. */
	pcm: Buffer;
}

export interface ClipSpeakers {
	samples: SpeakerSample[];
}

const seconds = (bytes: number) => bytes / BYTES_PER_SAMPLE / SAMPLE_RATE;
const bytesFor = (secondsValue: number) =>
	Math.round(secondsValue * SAMPLE_RATE) * BYTES_PER_SAMPLE;

export const letterFor = (index: number) =>
	index < 26 ? String.fromCharCode(65 + index) : `S${index + 1}`;

export function wavFromPcm(pcm: Buffer): Buffer {
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + pcm.length, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(SAMPLE_RATE, 24);
	header.writeUInt32LE(SAMPLE_RATE * BYTES_PER_SAMPLE, 28);
	header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(pcm.length, 40);
	return Buffer.concat([header, pcm]);
}

export interface Composed {
	wav: Buffer;
	/** Where each sample sits in the composed audio, in seconds. */
	spans: { letter: string; from: number; to: number }[];
	/** Where the clip starts in the composed audio, in seconds. */
	clipStart: number;
}

/** The known speakers' samples, each followed by a second of silence, then
 * the clip. */
export function compose(samples: SpeakerSample[], clipPcm: Buffer): Composed {
	const parts: Buffer[] = [];
	const spans: Composed["spans"] = [];
	let at = 0;
	for (const sample of samples) {
		const length = seconds(sample.pcm.length);
		spans.push({ letter: sample.letter, from: at, to: at + length });
		parts.push(sample.pcm, Buffer.alloc(bytesFor(GAP_SECONDS)));
		at += length + GAP_SECONDS;
	}
	parts.push(clipPcm);
	return { wav: wavFromPcm(Buffer.concat(parts)), spans, clipStart: at };
}

const middle = (item: SyncItem) =>
	item.StartTime !== undefined && item.EndTime !== undefined
		? (item.StartTime + item.EndTime) / 2
		: null;

const mostCommon = (values: string[]) => {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

export interface Assigned {
	/** The clip's own items, times relative to the clip. */
	items: SyncItem[];
	/** Transcribe label to speaker letter, for the clip's items. */
	letters: Map<string, string>;
	/** Samples of speakers first heard in this clip. */
	newSamples: SpeakerSample[];
}

/**
 * Splits a composed transcript back into the clip, and gives each of its
 * labels the letter of the sample Transcribe heard as the same voice, or a
 * new letter.
 */
export function assign(
	composed: Pick<Composed, "spans" | "clipStart">,
	items: SyncItem[],
	clipPcm: Buffer,
	known: number,
): Assigned {
	const sampleLabel = new Map<string, string>();
	for (const span of composed.spans) {
		const label = mostCommon(
			items.flatMap((item) => {
				const at = middle(item);
				return at !== null &&
					at >= span.from &&
					at < span.to &&
					item.SpeakerLabel
					? [item.SpeakerLabel]
					: [];
			}),
		);
		// Two samples heard as one voice say nothing about either.
		if (label && ![...sampleLabel.values()].includes(label)) {
			sampleLabel.set(span.letter, label);
		}
	}
	const letterOfLabel = new Map(
		[...sampleLabel].map(([letter, label]) => [label, letter]),
	);

	// Punctuation has no time; it stays with the word before it.
	const clipItems: SyncItem[] = [];
	let inClip = false;
	for (const item of items) {
		const at = middle(item);
		if (at !== null) inClip = at >= composed.clipStart;
		if (!inClip) continue;
		clipItems.push(
			item.StartTime !== undefined && item.EndTime !== undefined
				? {
						...item,
						StartTime: Math.max(0, item.StartTime - composed.clipStart),
						EndTime: Math.max(0, item.EndTime - composed.clipStart),
					}
				: item,
		);
	}

	const letters = new Map<string, string>();
	const newSamples: SpeakerSample[] = [];
	let next = known;
	for (const item of clipItems) {
		const label = item.SpeakerLabel;
		if (!label || letters.has(label)) continue;
		const existing = letterOfLabel.get(label);
		if (existing) {
			letters.set(label, existing);
			continue;
		}
		const sample = sampleFor(clipItems, label, clipPcm);
		// A voice too brief to sample stays unlabelled rather than becoming a
		// speaker no later clip could ever match.
		if (!sample || next >= MAX_SPEAKERS) continue;
		const letter = letterFor(next++);
		letters.set(label, letter);
		newSamples.push({ letter, pcm: sample });
	}
	return { items: clipItems, letters, newSamples };
}

/** The label's longest uninterrupted stretch in the clip, at most 6 s. */
function sampleFor(
	items: SyncItem[],
	label: string,
	pcm: Buffer,
): Buffer | null {
	let best: { from: number; to: number } | null = null;
	let run: { from: number; to: number } | null = null;
	for (const item of items) {
		if (item.StartTime === undefined || item.EndTime === undefined) continue;
		if (item.SpeakerLabel === label) {
			run = run
				? { from: run.from, to: item.EndTime }
				: { from: item.StartTime, to: item.EndTime };
			if (!best || run.to - run.from > best.to - best.from) best = run;
		} else {
			run = null;
		}
	}
	if (!best || best.to - best.from < SAMPLE_MIN_SECONDS) return null;
	const from = bytesFor(best.from);
	const to = Math.min(
		bytesFor(Math.min(best.to, best.from + SAMPLE_MAX_SECONDS)),
		pcm.length,
	);
	return to > from ? Buffer.from(pcm.subarray(from, to)) : null;
}
