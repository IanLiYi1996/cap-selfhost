import { Converter } from "opencc-js/t2cn";
import type {
	TranscriptResult,
	TranscriptWord,
} from "@/lib/transcription/words";

export class NoSpokenAudioError extends Error {
	constructor() {
		super("The recording has no spoken audio");
		this.name = "NoSpokenAudioError";
	}
}

// The languages Whisper-type models report, by code or by English name.
const LANGUAGE_CODES =
	"af am ar as az ba be bg bn bo br bs ca cs cy da de el en es et eu fa fi fo fr gl gu ha haw he hi hr ht hu hy id is it ja jv ka kk km kn ko la lb ln lo lt lv mg mi mk ml mn mr ms mt my ne nl nn no oc pa pl ps pt ro ru sa sd si sk sl sn so sq sr su sv sw ta te tg th tk tl tr tt uk ur uz vi yi yo yue zh".split(
		" ",
	);
const languageNames = new Intl.DisplayNames(["en"], { type: "language" });
const LANGUAGES = new Map(
	LANGUAGE_CODES.flatMap((code) => [
		[code, code],
		[(languageNames.of(code) ?? code).toLowerCase(), code],
	]),
);
LANGUAGES.set("mandarin", "zh");
LANGUAGES.set("tagalog", "tl");

function languageCode(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const name = value.trim().toLowerCase();
	return (
		LANGUAGES.get(name) ?? LANGUAGES.get(name.split(/[-_]/)[0] ?? "") ?? null
	);
}

let converter: ((text: string) => string) | undefined;
const toSimplified = (text: string) => {
	converter ??= Converter({ from: "t", to: "cn" });
	return converter(text);
};

function simplifierFor(language: string | null, text: string) {
	const chinese =
		language === "zh" ||
		(language === null &&
			/\p{Script=Han}/u.test(text) &&
			!/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text));
	return chinese ? toSimplified : (value: string) => value;
}

const isTextCharacter = (character: string) =>
	/[\p{L}\p{M}\p{N}]/u.test(character);
const hasText = (value: string) => /[\p{L}\p{M}\p{N}]/u.test(value);
const isPunctuation = (character: string) => /\p{P}/u.test(character);
const opensNext = (character: string, afterSpace: boolean) =>
	/[\p{Ps}\p{Pi}]/u.test(character) || (afterSpace && /["']/.test(character));

type TimedSegment = {
	start: number;
	end: number;
	text: string;
	speaker: string | null;
};

const validTimes = (
	start: unknown,
	end: unknown,
): { start: number; end: number } | null =>
	typeof start === "number" &&
	typeof end === "number" &&
	Number.isFinite(start) &&
	Number.isFinite(end) &&
	start >= 0 &&
	end >= start
		? { start, end }
		: null;

const records = (value: unknown): Record<string, unknown>[] =>
	Array.isArray(value)
		? value.filter(
				(entry): entry is Record<string, unknown> =>
					typeof entry === "object" && entry !== null,
			)
		: [];

const confidenceOf = (entry: Record<string, unknown>) => {
	const value = entry.probability ?? entry.confidence;
	return typeof value === "number" && Number.isFinite(value) ? value : null;
};

const speakerOf = (entry: Record<string, unknown>) =>
	typeof entry.speaker === "string" && entry.speaker.trim()
		? entry.speaker.trim()
		: null;

function readWords(value: unknown): TranscriptWord[] {
	const words: TranscriptWord[] = [];
	for (const entry of records(value)) {
		const text = typeof entry.word === "string" ? entry.word.trim() : "";
		const times = validTimes(entry.start, entry.end);
		if (!text || !times) continue;
		const previous = words.at(-1);
		if (!hasText(text) && previous && isPunctuation(text[0] ?? "")) {
			previous.text += text;
			continue;
		}
		words.push({
			text,
			...times,
			confidence: confidenceOf(entry),
			speaker: speakerOf(entry),
		});
	}
	return words;
}

function readSegments(value: unknown): TimedSegment[] {
	return records(value).flatMap((entry) => {
		const text = typeof entry.text === "string" ? entry.text.trim() : "";
		const times = validTimes(entry.start, entry.end);
		return text && times ? [{ ...times, text, speaker: speakerOf(entry) }] : [];
	});
}

type SegmentText = {
	characters: string[];
	/** Punctuation before character i that closes what came before it. */
	closing: Map<number, string>;
	opening: Map<number, string>;
};

function splitSegmentText(text: string): SegmentText {
	const characters: string[] = [];
	const closing = new Map<number, string>();
	const opening = new Map<number, string>();
	let afterSpace = true;
	for (const character of text) {
		if (isTextCharacter(character)) {
			characters.push(character.toLowerCase());
		} else if (isPunctuation(character)) {
			const at = characters.length;
			const loneDash = afterSpace && /\p{Pd}/u.test(character);
			if (opensNext(character, afterSpace)) {
				opening.set(at, (opening.get(at) ?? "") + character);
			} else if (!loneDash) {
				closing.set(at, (closing.get(at) ?? "") + character);
			}
		}
		afterSpace = /\s/u.test(character);
	}
	return { characters, closing, opening };
}

/**
 * Whisper-type services return words without punctuation; the segment texts
 * have it. Words are matched to a segment by their letters, and a segment
 * that says something else leaves its words as they are.
 */
function restorePunctuation(
	words: TranscriptWord[],
	segments: TimedSegment[],
): TranscriptWord[] {
	const result = [...words];
	let next = 0;
	for (const segment of segments) {
		const { characters, closing, opening } = splitSegmentText(segment.text);
		if (characters.length === 0) continue;
		const changed: TranscriptWord[] = [];
		let at = 0;
		let index = next;
		while (at < characters.length && index < words.length) {
			const word = words[index] as TranscriptWord;
			const letters = [...word.text.toLowerCase()].filter(isTextCharacter);
			if (letters.some((letter, i) => characters[at + i] !== letter)) break;
			const from = at;
			at += letters.length;
			const wordCharacters = [...word.text];
			const opensAlready = !isTextCharacter(wordCharacters[0] ?? "");
			const closesAlready = !isTextCharacter(wordCharacters.at(-1) ?? "");
			changed.push({
				...word,
				text: `${opensAlready ? "" : (opening.get(from) ?? "")}${word.text}${closesAlready ? "" : (closing.get(at) ?? "")}`,
			});
			index++;
		}
		if (at === characters.length) {
			result.splice(next, changed.length, ...changed);
			next = index;
		} else {
			while (
				next < words.length &&
				(words[next] as TranscriptWord).start < segment.end - 0.05
			) {
				next++;
			}
		}
	}
	return result;
}

const spokenAsCharacters = (character: string) =>
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}ー々]/u.test(character);

/** Chinese and Japanese by character, everything else at spaces. */
function splitUnits(text: string): string[] {
	const units: string[] = [];
	let current = "";
	let pending = "";
	let afterSpace = true;
	const flush = () => {
		if (current) units.push(current);
		current = "";
	};
	for (const character of text) {
		if (/\s/u.test(character)) {
			flush();
			afterSpace = true;
			continue;
		}
		if (spokenAsCharacters(character)) {
			flush();
			units.push(pending + character);
			pending = "";
		} else if (isTextCharacter(character) || !isPunctuation(character)) {
			current += pending + character;
			pending = "";
		} else if (opensNext(character, afterSpace)) {
			flush();
			pending += character;
		} else if (current) {
			current += character;
		} else if (units.length > 0) {
			units[units.length - 1] += character;
		}
		afterSpace = false;
	}
	flush();
	return units;
}

function estimateWords(segment: TimedSegment): TranscriptWord[] {
	const units = splitUnits(segment.text);
	const weights = units.map((unit) =>
		Math.max(1, [...unit].filter(isTextCharacter).length),
	);
	const total = weights.reduce((sum, weight) => sum + weight, 0);
	const length = segment.end - segment.start;
	let before = 0;
	return units.map((text, index) => {
		const start = segment.start + (length * before) / total;
		before += weights[index] ?? 0;
		return {
			text,
			start,
			end: segment.start + (length * before) / total,
			confidence: null,
			speaker: segment.speaker,
		};
	});
}

const MAX_JOIN_GAP_SECONDS = 0.3;
const chineseWords = new Intl.Segmenter("zh", { granularity: "word" });

/**
 * Captions and transcript cuts break between words, so characters that arrive
 * one by one are joined into the words they spell. Runs on the finished
 * transcript: stored results and the seams between chunks stay by character.
 */
export function joinCharacters(words: TranscriptWord[]): TranscriptWord[] {
	const letters = words.map((word) => [...word.text].filter(isTextCharacter));
	const single = (index: number) =>
		letters[index]?.length === 1 && spokenAsCharacters(letters[index][0] ?? "");
	const continues = (index: number) => {
		const word = words[index] as TranscriptWord;
		const next = words[index + 1];
		return (
			next !== undefined &&
			single(index + 1) &&
			next.speaker === word.speaker &&
			next.start >= word.start &&
			next.start - word.end <= MAX_JOIN_GAP_SECONDS &&
			isTextCharacter([...word.text].at(-1) ?? "") &&
			isTextCharacter([...next.text][0] ?? "")
		);
	};

	const joined: TranscriptWord[] = [];
	for (let from = 0; from < words.length; ) {
		let to = from + 1;
		if (single(from)) while (continues(to - 1)) to++;
		const run = words.slice(from, to);
		const spelled = letters.slice(from, to).flat().join("");
		const lengths =
			run.length === 1
				? [1]
				: Array.from(
						chineseWords.segment(spelled),
						({ segment }) => [...segment].length,
					);
		let at = 0;
		for (const length of lengths) {
			const parts = run.slice(at, at + length);
			const first = parts[0] as TranscriptWord;
			const known = parts.flatMap(({ confidence }) => confidence ?? []);
			joined.push({
				...first,
				text: parts.map((part) => part.text).join(""),
				end: (parts.at(-1) as TranscriptWord).end,
				confidence: known.length > 0 ? Math.min(...known) : null,
			});
			at += length;
		}
		from = to;
	}
	return joined;
}

/** Labels speakers A, B, ... in order of appearance. */
export function letterSpeakers(words: TranscriptWord[]): TranscriptWord[] {
	const letters = new Map<string, string>();
	return words.map((word) => {
		if (!word.speaker) return { ...word, speaker: null };
		let letter = letters.get(word.speaker);
		if (!letter) {
			const index = letters.size;
			letter = index < 26 ? String.fromCharCode(65 + index) : `S${index + 1}`;
			letters.set(word.speaker, letter);
		}
		return { ...word, speaker: letter };
	});
}

/** A segment the service gave no words for would otherwise vanish. */
function addMissingSegments(
	words: TranscriptWord[],
	segments: TimedSegment[],
): TranscriptWord[] {
	const missing = segments.filter(
		(segment) =>
			hasText(segment.text) &&
			!words.some(
				(word) => word.end > segment.start && word.start < segment.end,
			),
	);
	return missing.length === 0
		? words
		: [...words, ...missing.flatMap(estimateWords)].sort(
				(a, b) => a.start - b.start,
			);
}

// Captions drop words that take no time, which can turn a sentence around.
const MIN_WORD_SECONDS = 0.01;

export function normalizeServiceResponse(
	raw: unknown,
	model: string,
): TranscriptResult {
	const record =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	if (
		typeof record.text !== "string" &&
		!Array.isArray(record.words) &&
		!Array.isArray(record.segments)
	) {
		throw new Error("The service did not return a transcript");
	}
	const text = typeof record.text === "string" ? record.text.trim() : "";
	const language = languageCode(record.language);
	const segments = readSegments(record.segments);
	const rawWords = Array.isArray(record.words) ? record.words : [];
	const spokenWords = readWords(rawWords);

	let words: TranscriptWord[];
	if (rawWords.length > 0) {
		if (spokenWords.length === 0) {
			throw new Error("The service returned no usable word times");
		}
		words = addMissingSegments(
			restorePunctuation(spokenWords, segments),
			segments,
		);
	} else if (segments.length > 0) {
		const simplify = simplifierFor(
			language,
			segments.map((segment) => segment.text).join(""),
		);
		words = segments.flatMap((segment) =>
			estimateWords({ ...segment, text: simplify(segment.text) }),
		);
	} else {
		const anySegmentText = records(record.segments).some(
			(entry) => typeof entry.text === "string" && entry.text.trim(),
		);
		if (text || anySegmentText) {
			throw new Error("The service returned no timestamps");
		}
		throw new NoSpokenAudioError();
	}
	if (words.length === 0) throw new NoSpokenAudioError();

	const simplify = simplifierFor(
		language,
		words.map((word) => word.text).join(""),
	);
	const duration = record.duration;
	return {
		language,
		model,
		durationSeconds:
			typeof duration === "number" && Number.isFinite(duration) && duration > 0
				? duration
				: (words.at(-1)?.end ?? 0),
		...(rawWords.length === 0 ? { estimatedWordTimes: true } : {}),
		words: letterSpeakers(words).map((word) => ({
			...word,
			end: Math.max(word.end, word.start + MIN_WORD_SECONDS),
			text: simplify(word.text),
		})),
	};
}

export function normalizeVoiceGatewayTranscript(
	raw: unknown,
): TranscriptResult {
	const record =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	if (!Array.isArray(record.transcript)) {
		throw new Error("Voice Gateway did not return a transcript");
	}
	return normalizeServiceResponse(
		{ language: record.language, segments: record.transcript },
		`voice-gateway-${typeof record.asrMode === "string" && record.asrMode ? record.asrMode : "unknown"}`,
	);
}
