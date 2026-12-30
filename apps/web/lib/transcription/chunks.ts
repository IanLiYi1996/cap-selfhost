export const CHUNK_CONCURRENCY = 3;

export interface TranscribeChunk {
	startSeconds: number;
	/** Null runs to the end of the audio. */
	durationSeconds: number | null;
}

/**
 * Equal chunks of at most `maxSeconds`, each overlapping the next by
 * `overlapSeconds` so words cut at a boundary are heard whole in one chunk and
 * speakers can be matched across it.
 */
export function planTranscribeChunks(
	totalSeconds: number,
	maxSeconds: number,
	overlapSeconds: number,
): TranscribeChunk[] {
	if (totalSeconds <= maxSeconds) {
		return [{ startSeconds: 0, durationSeconds: null }];
	}
	const count = Math.ceil(
		(totalSeconds - overlapSeconds) / (maxSeconds - overlapSeconds),
	);
	const length = Math.floor(
		(totalSeconds + (count - 1) * overlapSeconds) / count,
	);
	return Array.from({ length: count }, (_, index) => ({
		startSeconds: index * (length - overlapSeconds),
		durationSeconds: index === count - 1 ? null : length,
	}));
}

export interface TimedItem {
	content: string;
	/** Absolute; punctuation, which has no time of its own, takes its word's. */
	start: number;
	end: number;
	punctuation: boolean;
	speaker: string | null;
}

export interface TimedChunk {
	startSeconds: number;
	languageCode: string | null;
	/** Timed from the start of the recording, not of the chunk. */
	items: TimedItem[];
}

const spokenOverlap = (
	items: TimedItem[],
	speaker: string,
	other: TimedItem[],
	otherSpeaker: string,
	from: number,
	to: number,
) => {
	let total = 0;
	for (const a of items) {
		if (a.punctuation || a.speaker !== speaker) continue;
		for (const b of other) {
			if (b.punctuation || b.speaker !== otherSpeaker) continue;
			const start = Math.max(a.start, b.start, from);
			const end = Math.min(a.end, b.end, to);
			if (end > start) total += end - start;
		}
	}
	return total;
};

/**
 * Speaker labels are per request, so spk_0 in one chunk need not be spk_0 in
 * the next. Within the overlap both chunks heard the same speech: each label
 * in the later chunk takes the earlier label it talks over the longest, and
 * labels with no match become new speakers.
 */
export function matchSpeakers(
	earlier: TimedItem[],
	later: TimedItem[],
	from: number,
	to: number,
	nextIndex: () => number,
): Map<string, string> {
	const labels = (items: TimedItem[]) => [
		...new Set(
			items.flatMap((item) =>
				item.speaker && !item.punctuation ? [item.speaker] : [],
			),
		),
	];
	const pairs = labels(later)
		.flatMap((laterLabel) =>
			labels(earlier).map((earlierLabel) => ({
				laterLabel,
				earlierLabel,
				seconds: spokenOverlap(
					later,
					laterLabel,
					earlier,
					earlierLabel,
					from,
					to,
				),
			})),
		)
		.filter((pair) => pair.seconds > 0)
		.sort((a, b) => b.seconds - a.seconds);

	const mapping = new Map<string, string>();
	const taken = new Set<string>();
	for (const pair of pairs) {
		if (mapping.has(pair.laterLabel) || taken.has(pair.earlierLabel)) continue;
		mapping.set(pair.laterLabel, pair.earlierLabel);
		taken.add(pair.earlierLabel);
	}
	for (const label of labels(later)) {
		if (!mapping.has(label)) mapping.set(label, `spk_${nextIndex()}`);
	}
	return mapping;
}

export const mostCommon = (values: string[]) => {
	const counts = new Map<string, number>();
	for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
	return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
};

export interface AlignedTranscript {
	items: TimedItem[];
	languageCode: string | null;
	/** The chunks each speaker was heard in. */
	chunksOf: Map<string, Set<number>>;
	/** The chunk each speaker first appeared in. */
	introducedIn: Map<string, number>;
}

/**
 * Joins chunk transcripts on one timeline. Chunks hand over in the middle of
 * their overlap, away from the clipped edges of either one.
 */
export function alignTimedChunks(
	chunks: TimedChunk[],
	overlapSeconds: number,
): AlignedTranscript {
	let merged: TimedItem[] = [];
	let speakerCount = 0;
	const nextIndex = () => speakerCount++;
	const chunksOf = new Map<string, Set<number>>();
	const introducedIn = new Map<string, number>();

	chunks.forEach((chunk, index) => {
		const { items } = chunk;
		const mapping =
			index === 0
				? new Map(
						[...new Set(items.flatMap((item) => item.speaker ?? []))].map(
							(label) => [label, `spk_${nextIndex()}`] as const,
						),
					)
				: matchSpeakers(
						merged,
						items,
						chunk.startSeconds,
						chunk.startSeconds + overlapSeconds,
						nextIndex,
					);
		for (const label of mapping.values()) {
			if (!introducedIn.has(label)) introducedIn.set(label, index);
			const seen = chunksOf.get(label) ?? new Set<number>();
			seen.add(index);
			chunksOf.set(label, seen);
		}
		const mapped = items.map((item) => ({
			...item,
			speaker: item.speaker ? (mapping.get(item.speaker) ?? null) : null,
		}));
		if (index === 0) {
			merged = mapped;
			return;
		}
		const handover = chunk.startSeconds + overlapSeconds / 2;
		merged = [
			...merged.filter((item) => item.start < handover),
			...mapped.filter((item) => item.start >= handover),
		];
	});

	return {
		items: merged,
		languageCode: mostCommon(
			chunks.flatMap((chunk) =>
				chunk.languageCode ? [chunk.languageCode] : [],
			),
		),
		chunksOf,
		introducedIn,
	};
}

export async function mapLimited<T, R>(
	values: T[],
	limit: number,
	run: (value: T, index: number) => Promise<R>,
): Promise<R[]> {
	const results = new Array<R>(values.length);
	let next = 0;
	const worker = async () => {
		while (next < values.length) {
			const index = next++;
			results[index] = await run(values[index] as T, index);
		}
	};
	await Promise.all(
		Array.from({ length: Math.min(limit, values.length) }, worker),
	);
	return results;
}
