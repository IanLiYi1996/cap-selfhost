import {
	HeadObjectCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import {
	type SyncLanguage,
	TranscribeAudioCommand,
	TranscribeClient,
	type VocabularySettingsEntry,
} from "@aws-sdk/client-transcribe";
import { serverEnv } from "@cap/env";
import {
	parseTranscribeResult,
	transcribeLanguageSettings,
} from "@/lib/aws-transcribe";
import {
	type SyncLanguageSettings,
	syncLanguage,
	syncLanguageSettings,
	syncVocabularySettings,
} from "@/lib/aws-transcribe-sync";
import {
	loadClipSpeakers,
	saveClipSpeakers,
} from "@/lib/meetings/clip-speaker-store";
import { assign, compose } from "@/lib/meetings/clip-speakers";
import { parseWavClip } from "@/lib/meetings/wav";
import { joinFragments } from "@/lib/text-join";
import {
	correctionRules,
	readyVocabularies,
} from "@/lib/transcribe-vocabulary-store";
import { applyCorrections } from "@/lib/transcript-corrections";

/**
 * Desktop meeting clips (WAV, at most two minutes) through Transcribe's
 * synchronous API, about 4 s for a full clip. When the app names the
 * meeting track, speaker letters hold across its clips (see clip-speakers).
 */

const HAN = /\p{Script=Han}/u;

// A clip of at least 4 s that is not silence and yields under 0.6 words a
// second (speech runs at 2-3) was most likely heard in the wrong language.
const SPARSE_MIN_SECONDS = 4;
const SPARSE_MIN_RMS_DB = -55;
const SPARSE_WORDS_PER_SECOND = 0.6;
const LANGUAGE_MEMORY_MS = 3 * 60 * 60 * 1000;
const languageMemory = new Map<
	string,
	{ language: SyncLanguage; at: number }
>();

/** The language a meeting track (or, for repairs, a user) settled on lately;
 * clips sent with it skip language identification, which errs on short or
 * mixed clips. */
function rememberedLanguage(key: string): SyncLanguage | null {
	const entry = languageMemory.get(key);
	if (!entry || Date.now() - entry.at > LANGUAGE_MEMORY_MS) return null;
	return entry.language;
}

function rememberLanguage(key: string, language: SyncLanguage) {
	languageMemory.delete(key);
	languageMemory.set(key, { language, at: Date.now() });
	if (languageMemory.size > 500) {
		const oldest = languageMemory.keys().next().value;
		if (oldest) languageMemory.delete(oldest);
	}
}

const syncCode = (detected: string | null | undefined) =>
	detected ? syncLanguage(detected) : null;

/**
 * An entry names a vocabulary or lists phrases, not both, so the meeting's
 * own keywords replace the organization vocabulary for the languages they
 * suit; Chinese keywords are left out of other languages.
 */
export function clipVocabularySettings(
	language: SyncLanguageSettings,
	keywords: string[],
	vocabularies: Record<string, string>,
): VocabularySettingsEntry[] {
	const named = syncVocabularySettings(language, vocabularies);
	const languages =
		"Language" in language ? [language.Language] : language.LanguageOptions;
	return languages.flatMap((code) => {
		const phrases = keywords.filter(
			(keyword) => code.startsWith("zh") || !HAN.test(keyword),
		);
		if (phrases.length > 0) {
			return [
				{
					Language: code,
					Phrases: phrases.slice(0, 100).map((text) => ({ Text: text })),
				},
			];
		}
		return named.filter((entry) => entry.Language === code);
	});
}

/** RMS and peak of the clip's 16-bit samples, in dBFS. */
export function clipLevels(wav: Uint8Array) {
	const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
	// Clips are parsed as canonical PCM WAV before they get here.
	const start = 44;
	let sum = 0;
	let peak = 0;
	let count = 0;
	for (let offset = start; offset + 1 < wav.byteLength; offset += 2) {
		const sample = view.getInt16(offset, true) / 32_768;
		sum += sample * sample;
		peak = Math.max(peak, Math.abs(sample));
		count++;
	}
	const db = (value: number) =>
		value > 0 ? Math.round(20 * Math.log10(value) * 10) / 10 : -120;
	return { rmsDb: db(Math.sqrt(sum / Math.max(1, count))), peakDb: db(peak) };
}

export async function transcribeMeetingClip(params: {
	wav: Uint8Array;
	language: string;
	keywords: string[];
	orgId: string | null;
	signal: AbortSignal;
	/** Labels the diagnostics line (session:seq). */
	clipId?: string;
	/** The meeting track whose speakers the clip's letters continue. */
	speakers?: { userId: string; session: string };
	/** Clips without a track (repairs) remember a language per user. */
	userId?: string;
}) {
	const env = serverEnv();
	const language = syncLanguageSettings(
		transcribeLanguageSettings(
			params.language,
			env.TRANSCRIBE_LANGUAGE_OPTIONS,
		),
	);
	if (!language) throw new Error("language_unsupported");

	const [vocabularies, corrections] = await Promise.all([
		params.keywords.length > 0
			? Promise.resolve({})
			: readyVocabularies(params.orgId),
		correctionRules(params.orgId),
	]);
	const vocabularySettings = clipVocabularySettings(
		language,
		params.keywords,
		vocabularies,
	);
	const clip = parseWavClip(params.wav);
	if (!clip.ok) throw new Error(`audio: ${clip.error}`);
	const clipPcm = Buffer.from(
		params.wav.buffer,
		params.wav.byteOffset + clip.dataOffset,
		clip.dataBytes,
	);
	const known = params.speakers
		? await loadClipSpeakers(params.speakers.userId, params.speakers.session)
		: null;
	const composed = known ? compose(known.samples, clipPcm) : null;

	const client = new TranscribeClient({ region: env.CAP_AWS_REGION });
	const attempt = async (settings: SyncLanguageSettings) => {
		const wanted =
			"Language" in settings ? [settings.Language] : settings.LanguageOptions;
		const vocabulary = vocabularySettings.filter((entry) =>
			wanted.includes(entry.Language as SyncLanguage),
		);
		const response = await client.send(
			new TranscribeAudioCommand({
				Media: { MediaBytes: composed ? composed.wav : params.wav },
				...settings,
				...(composed ? { ShowSpeakerLabels: true, MaxSpeakerLabels: 10 } : {}),
				...(vocabulary.length > 0 ? { VocabularySettings: vocabulary } : {}),
			}),
			{ abortSignal: params.signal },
		);
		const result = response.TranscriptResponse;
		const all = result?.Results?.Items ?? [];
		const assigned =
			known && composed
				? assign(composed, all, clipPcm, known.samples.length)
				: null;
		const items = assigned
			? assigned.items.map((item) => ({
					...item,
					SpeakerLabel: item.SpeakerLabel
						? assigned.letters.get(item.SpeakerLabel)
						: undefined,
				}))
			: all;
		return {
			result,
			items,
			newSamples: assigned?.newSamples ?? [],
			detected: result?.Metadata?.LanguageCode ?? null,
			words: items.filter((item) => item.StartTime !== undefined).length,
		};
	};

	const clipSeconds = clip.durationMs / 1000;
	const levels = clipLevels(params.wav);
	const sparse = (words: number) =>
		clipSeconds >= SPARSE_MIN_SECONDS &&
		levels.rmsDb > SPARSE_MIN_RMS_DB &&
		words / clipSeconds < SPARSE_WORDS_PER_SECOND;
	const options =
		"Language" in language ? [language.Language] : language.LanguageOptions;
	const memoryKey = params.speakers
		? `${params.speakers.userId}\n${params.speakers.session}`
		: params.userId
			? `${params.userId}\n`
			: null;
	const remembered = memoryKey ? rememberedLanguage(memoryKey) : null;
	const preferred =
		remembered && options.includes(remembered) ? remembered : null;

	let best = await attempt(preferred ? { Language: preferred } : language);
	const tried: string[] = [preferred ?? "identify"];
	if (sparse(best.words) && options.length > 1) {
		// A clip identified (or remembered) as the wrong language comes back
		// nearly empty: a Chinese clip forced to English gave 0 characters
		// where Chinese gave 176. The other candidates get a try and the
		// fullest transcript wins.
		const first = preferred ?? syncCode(best.detected);
		for (const other of options.filter((code) => code !== first)) {
			const retry = await attempt({ Language: other });
			tried.push(other);
			if (retry.words > best.words) best = retry;
		}
	}
	const chosen = syncCode(best.detected) ?? preferred;
	if (memoryKey && chosen && !sparse(best.words) && best.words > 0) {
		rememberLanguage(memoryKey, chosen);
	}
	const { result, items } = best;
	if (best.newSamples.length > 0 && known && params.speakers) {
		await saveClipSpeakers(params.speakers.userId, params.speakers.session, {
			samples: [...known.samples, ...best.newSamples],
		});
	}
	const parsed = parseTranscribeResult(
		clipBatchOutput(items, result?.Metadata?.LanguageCode ?? null),
	);
	const words = applyCorrections(parsed.words, corrections);
	// Short-lived diagnostics for clip quality: what was asked, what
	// Transcribe heard, and how loud the clip was. No speech is logged.
	console.log(
		"[meetings-aws]",
		JSON.stringify({
			clip: params.clipId ?? null,
			language: params.language,
			keywords: params.keywords.length,
			vocabulary: vocabularySettings.map((entry) =>
				entry.VocabularyName ? entry.Language : `${entry.Language}:phrases`,
			),
			detected: result?.Metadata?.LanguageCode ?? null,
			items: result?.Results?.Items?.length ?? 0,
			chars: words.reduce((total, word) => total + word.text.length, 0),
			...clipLevels(params.wav),
		}),
	);
	if (await debugClipsEnabled()) {
		await saveDebugClip(params.wav, result, params.clipId).catch((error) =>
			console.warn("[meetings-aws] could not save a debug clip", error),
		);
	}
	return {
		text: joinFragments(words.map((word) => word.text)),
		language: words.length > 0 ? parsed.language : null,
		words: words.map((word) => ({
			text: word.text,
			startMs: Math.round(word.start * 1000),
			endMs: Math.round(word.end * 1000),
			// The sync API reports no per-word confidence.
			confidence: 1,
			...(params.speakers ? { speaker: word.speaker ?? null } : {}),
		})),
	};
}

/**
 * The batch output format parseTranscribeResult reads. Speaker letters pass
 * through as spk_<index> ("A" is spk_0); runs of bare punctuation keep only
 * their first mark.
 */
export function clipBatchOutput(
	items: {
		Content?: string;
		StartTime?: number;
		EndTime?: number;
		SpeakerLabel?: string;
	}[],
	languageCode: string | null,
) {
	const out: Record<string, unknown>[] = [];
	let lastWasPunctuation = true;
	for (const item of items) {
		const content = item.Content?.trim();
		if (!content) continue;
		if (item.StartTime === undefined || item.EndTime === undefined) {
			if (lastWasPunctuation) continue;
			out.push({ type: "punctuation", alternatives: [{ content }] });
			lastWasPunctuation = true;
			continue;
		}
		const letter = item.SpeakerLabel;
		const index =
			letter && /^[A-Z]$/.test(letter) ? letter.charCodeAt(0) - 65 : null;
		out.push({
			type: "pronunciation",
			start_time: String(item.StartTime),
			end_time: String(item.EndTime),
			...(index !== null ? { speaker_label: `spk_${index}` } : {}),
			alternatives: [{ content }],
		});
		lastWasPunctuation = false;
	}
	return { results: { language_code: languageCode, items: out } };
}

const DEBUG_PREFIX = "system/meeting-debug";
let debugChecked: { at: number; enabled: Promise<boolean> } | null = null;

/** Clips are kept for diagnosis only while an operator has put
 * system/meeting-debug/ENABLED in the bucket (checked once a minute). */
function debugClipsEnabled(): Promise<boolean> {
	if (debugChecked && Date.now() - debugChecked.at < 60_000) {
		return debugChecked.enabled;
	}
	const env = serverEnv();
	const enabled = new S3Client({ region: env.CAP_AWS_REGION })
		.send(
			new HeadObjectCommand({
				Bucket: env.CAP_AWS_BUCKET,
				Key: `${DEBUG_PREFIX}/ENABLED`,
			}),
		)
		.then(
			() => true,
			() => false,
		);
	debugChecked = { at: Date.now(), enabled };
	return enabled;
}

async function saveDebugClip(
	wav: Uint8Array,
	result: unknown,
	clipId: string | undefined,
) {
	const env = serverEnv();
	const s3 = new S3Client({ region: env.CAP_AWS_REGION });
	const key = `${DEBUG_PREFIX}/${Date.now()}-${(clipId ?? "clip").replace(/[^\w.-]+/g, "_")}`;
	await s3.send(
		new PutObjectCommand({
			Bucket: env.CAP_AWS_BUCKET,
			Key: `${key}.wav`,
			Body: wav,
			ContentType: "audio/wav",
		}),
	);
	await s3.send(
		new PutObjectCommand({
			Bucket: env.CAP_AWS_BUCKET,
			Key: `${key}.json`,
			Body: JSON.stringify(result),
			ContentType: "application/json",
		}),
	);
}
