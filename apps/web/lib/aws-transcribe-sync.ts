import {
	type SyncItem,
	type SyncLanguage,
	TranscribeAudioCommand,
	TranscribeClient,
	type VocabularySettingsEntry,
} from "@aws-sdk/client-transcribe";
import type { transcribeLanguageSettings } from "@/lib/aws-transcribe";
import {
	type AlignedTranscript,
	alignTimedChunks,
	CHUNK_CONCURRENCY,
	mapLimited,
	mostCommon,
	planTranscribeChunks as planChunks,
	type TimedItem,
	type TranscribeChunk,
} from "@/lib/transcription/chunks";

/**
 * Amazon Transcribe's synchronous TranscribeAudio. On a 30-minute Chinese
 * meeting it took 25 s where the batch job took 187 s, and a blind review of
 * fifteen 2-minute windows preferred it in 10 of them (4 for batch), mostly
 * for English terms inside Chinese speech. It accepts at most an hour of
 * audio per request, so longer recordings are cut into overlapping chunks.
 */

export const SYNC_MAX_CHUNK_SECONDS = 59 * 60;
export const SYNC_CHUNK_OVERLAP_SECONDS = 60;
const MAX_SPEAKER_LABELS = 10;

const SYNC_LANGUAGES: Record<string, SyncLanguage> = {
	de: "de",
	en: "en",
	es: "es",
	fr: "fr",
	it: "it",
	ja: "ja",
	ko: "ko",
	pt: "pt",
};

/** The sync API's code for a batch language code, or null when it has none. */
export function syncLanguage(code: string): SyncLanguage | null {
	if (code === "zh-CN" || code === "zh-HK" || code === "zh-TW") return code;
	if (code.startsWith("zh")) return null;
	return SYNC_LANGUAGES[code.split("-")[0] ?? ""] ?? null;
}

type JobLanguageSettings = ReturnType<typeof transcribeLanguageSettings>;

export type SyncLanguageSettings =
	| { Language: SyncLanguage }
	| {
			LanguageDetectionMode: "IDENTIFY_LANGUAGE";
			LanguageOptions: SyncLanguage[];
	  };

/**
 * Null when a candidate language has no sync equivalent; dropping it would
 * silently mistranscribe recordings in that language, so those use batch.
 */
export function syncLanguageSettings(
	settings: JobLanguageSettings,
): SyncLanguageSettings | null {
	const codes =
		"LanguageCode" in settings
			? [settings.LanguageCode]
			: settings.LanguageOptions;
	const languages: SyncLanguage[] = [];
	for (const code of codes) {
		const language = syncLanguage(code);
		if (!language) return null;
		if (!languages.includes(language)) languages.push(language);
	}
	const [only] = languages;
	if (!only) return null;
	return languages.length === 1
		? { Language: only }
		: {
				LanguageDetectionMode: "IDENTIFY_LANGUAGE",
				LanguageOptions: languages,
			};
}

/** Org vocabularies (keyed by batch language code) for the sync request. */
export function syncVocabularySettings(
	settings: SyncLanguageSettings,
	vocabularies: Record<string, string>,
): VocabularySettingsEntry[] {
	const wanted =
		"Language" in settings ? [settings.Language] : settings.LanguageOptions;
	const entries: VocabularySettingsEntry[] = [];
	for (const [code, name] of Object.entries(vocabularies)) {
		const language = syncLanguage(code);
		if (
			language &&
			wanted.includes(language) &&
			!entries.some((entry) => entry.Language === language)
		) {
			entries.push({ Language: language, VocabularyName: name });
		}
	}
	return entries;
}

export const planTranscribeChunks = (
	totalSeconds: number,
	maxSeconds = SYNC_MAX_CHUNK_SECONDS,
	overlapSeconds = SYNC_CHUNK_OVERLAP_SECONDS,
) => planChunks(totalSeconds, maxSeconds, overlapSeconds);

export interface ChunkTranscript {
	startSeconds: number;
	languageCode: string | null;
	items: SyncItem[];
}

function timedItems(chunk: ChunkTranscript): TimedItem[] {
	const timed: TimedItem[] = [];
	for (const item of chunk.items) {
		const content = item.Content?.trim();
		if (!content) continue;
		const previous = timed.at(-1);
		if (item.StartTime === undefined || item.EndTime === undefined) {
			// Runs of bare punctuation appear where the audio ends mid-sentence;
			// one mark is all a reader needs.
			if (!previous || previous.punctuation) continue;
			timed.push({
				content,
				start: previous.start,
				end: previous.end,
				punctuation: true,
				speaker: previous.speaker,
			});
			continue;
		}
		timed.push({
			content,
			start: chunk.startSeconds + item.StartTime,
			end: chunk.startSeconds + item.EndTime,
			punctuation: false,
			speaker: item.SpeakerLabel ?? null,
		});
	}
	return timed;
}

export const alignChunks = (
	chunks: ChunkTranscript[],
	overlapSeconds = SYNC_CHUNK_OVERLAP_SECONDS,
): AlignedTranscript =>
	alignTimedChunks(
		chunks.map((chunk) => ({ ...chunk, items: timedItems(chunk) })),
		overlapSeconds,
	);

/**
 * The batch job's output format, so storing, reuse and parsing stay the
 * same for both APIs. Speakers are renumbered in order of appearance.
 */
export function toBatchOutput(
	items: TimedItem[],
	languageCode: string | null,
	merges: Map<string, string> = new Map(),
) {
	const resolve = (label: string) => {
		let current = label;
		while (merges.has(current)) current = merges.get(current) as string;
		return current;
	};
	const numbers = new Map<string, string>();
	const number = (label: string) => {
		const root = resolve(label);
		let value = numbers.get(root);
		if (!value) {
			value = `spk_${numbers.size}`;
			numbers.set(root, value);
		}
		return value;
	};
	return {
		results: {
			language_code: languageCode,
			items: items.map((item) =>
				item.punctuation
					? { type: "punctuation", alternatives: [{ content: item.content }] }
					: {
							type: "pronunciation",
							start_time: item.start.toFixed(3),
							end_time: item.end.toFixed(3),
							...(item.speaker ? { speaker_label: number(item.speaker) } : {}),
							alternatives: [{ content: item.content }],
						},
			),
		},
	};
}

export function mergeChunkTranscripts(
	chunks: ChunkTranscript[],
	overlapSeconds = SYNC_CHUNK_OVERLAP_SECONDS,
) {
	const aligned = alignChunks(chunks, overlapSeconds);
	return toBatchOutput(aligned.items, aligned.languageCode);
}

export interface SpeakerSample {
	speaker: string;
	startSeconds: number;
	durationSeconds: number;
}

export const SAMPLE_GAP_SECONDS = 1;
const SAMPLES_PER_SPEAKER = 2;
const SAMPLE_MAX_SECONDS = 12;
const SAMPLE_MIN_SECONDS = 2;

/** Each speaker's longest uninterrupted stretches, for voice comparison. */
export function speakerSamples(items: TimedItem[]): SpeakerSample[] {
	const runs: SpeakerSample[] = [];
	let run: { speaker: string; start: number; end: number } | null = null;
	const close = () => {
		if (run && run.end - run.start >= SAMPLE_MIN_SECONDS) {
			runs.push({
				speaker: run.speaker,
				startSeconds: run.start,
				durationSeconds: Math.min(SAMPLE_MAX_SECONDS, run.end - run.start),
			});
		}
		run = null;
	};
	for (const item of items) {
		if (item.punctuation) continue;
		if (!item.speaker || item.speaker !== run?.speaker) {
			close();
			if (item.speaker) {
				run = { speaker: item.speaker, start: item.start, end: item.end };
			}
			continue;
		}
		run.end = item.end;
	}
	close();
	const bySpeaker = new Map<string, SpeakerSample[]>();
	for (const sample of runs.sort(
		(a, b) => b.durationSeconds - a.durationSeconds,
	)) {
		const list = bySpeaker.get(sample.speaker) ?? [];
		if (list.length < SAMPLES_PER_SPEAKER) list.push(sample);
		bySpeaker.set(sample.speaker, list);
	}
	return [...bySpeaker.values()]
		.flat()
		.sort((a, b) => a.startSeconds - b.startSeconds);
}

/**
 * Speakers only matched through the overlap stay apart when one of them is
 * silent there. A second request hears samples of every speaker back to
 * back; a speaker new in a later chunk whose samples get the label of an
 * earlier speaker is that speaker, unless both were heard in the same chunk
 * (diarization within one chunk already told them apart).
 */
export function bridgeMerges(
	aligned: Pick<AlignedTranscript, "chunksOf" | "introducedIn">,
	samples: SpeakerSample[],
	compiled: SyncItem[],
	gapSeconds = SAMPLE_GAP_SECONDS,
): Map<string, string> {
	const votes = new Map<string, string[]>();
	let offset = 0;
	for (const sample of samples) {
		const from = offset;
		const to = offset + sample.durationSeconds;
		for (const item of compiled) {
			if (item.StartTime === undefined || item.EndTime === undefined) continue;
			const middle = (item.StartTime + item.EndTime) / 2;
			if (middle >= from && middle < to && item.SpeakerLabel) {
				const list = votes.get(sample.speaker) ?? [];
				list.push(item.SpeakerLabel);
				votes.set(sample.speaker, list);
			}
		}
		offset = to + gapSeconds;
	}
	const voice = new Map(
		[...votes].map(([speaker, labels]) => [speaker, mostCommon(labels)]),
	);

	const merges = new Map<string, string>();
	const chunks = new Map(
		[...aligned.chunksOf].map(([label, set]) => [label, new Set(set)]),
	);
	const order = [...aligned.introducedIn].sort((a, b) => a[1] - b[1]);
	for (const [speaker, introduced] of order) {
		if (introduced === 0 || !voice.get(speaker)) continue;
		const own = chunks.get(speaker) ?? new Set<number>();
		const target = order.find(
			([other, otherIntroduced]) =>
				otherIntroduced < introduced &&
				!merges.has(other) &&
				voice.get(other) === voice.get(speaker) &&
				![...(chunks.get(other) ?? [])].some((chunk) => own.has(chunk)),
		)?.[0];
		if (!target) continue;
		merges.set(speaker, target);
		for (const chunk of own) chunks.get(target)?.add(chunk);
	}
	return merges;
}

export async function transcribeSync(params: {
	region: string;
	bucket: string;
	language: SyncLanguageSettings;
	vocabularies: VocabularySettingsEntry[];
	chunks: TranscribeChunk[];
	/** S3 key holding the audio of one chunk. */
	chunkKey: (chunk: TranscribeChunk, index: number) => Promise<string>;
	/** S3 key of the samples played back to back, SAMPLE_GAP_SECONDS apart. */
	samplesKey?: (samples: SpeakerSample[]) => Promise<string>;
}) {
	const client = new TranscribeClient({ region: params.region });
	const request = (key: string, vocabularies: VocabularySettingsEntry[]) =>
		client
			.send(
				new TranscribeAudioCommand({
					Media: { MediaFileUri: `s3://${params.bucket}/${key}` },
					...params.language,
					ShowSpeakerLabels: true,
					MaxSpeakerLabels: MAX_SPEAKER_LABELS,
					...(vocabularies.length > 0
						? { VocabularySettings: vocabularies }
						: {}),
				}),
			)
			.then((response) => response.TranscriptResponse);

	const transcripts = await mapLimited(
		params.chunks,
		CHUNK_CONCURRENCY,
		async (chunk, index): Promise<ChunkTranscript> => {
			const result = await request(
				await params.chunkKey(chunk, index),
				params.vocabularies,
			);
			return {
				startSeconds: chunk.startSeconds,
				languageCode: result?.Metadata?.LanguageCode ?? null,
				items: result?.Results?.Items ?? [],
			};
		},
	);
	const aligned = alignChunks(transcripts);

	let merges = new Map<string, string>();
	const laterSpeakers = [...aligned.introducedIn.values()].some(
		(chunk) => chunk > 0,
	);
	if (params.samplesKey && laterSpeakers) {
		try {
			const samples = speakerSamples(aligned.items);
			const compiled = await request(await params.samplesKey(samples), []);
			merges = bridgeMerges(aligned, samples, compiled?.Results?.Items ?? []);
		} catch (error) {
			console.warn(
				"[aws-transcribe] Speaker matching across chunks failed",
				error,
			);
		}
	}
	return toBatchOutput(aligned.items, aligned.languageCode, merges);
}
