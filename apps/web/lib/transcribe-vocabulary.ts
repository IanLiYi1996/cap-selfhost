/**
 * An organization's custom vocabulary for Amazon Transcribe, edited as text:
 * one term per line, optionally `spoken -> shown`. Transcribe keeps one
 * vocabulary per language, so each term goes to the languages it can be
 * spoken in: terms with Chinese characters to Chinese only, Latin terms to
 * every configured language (a Chinese vocabulary accepts English words,
 * which is where Chinese meetings lose terms like GraphRAG).
 */

export const MAX_VOCABULARY_TERMS = 1000;
const MAX_PHRASE_LENGTH = 256;
// Transcribe's limit for a vocabulary file.
const MAX_FILE_BYTES = 50 * 1024;

export type VocabularyTerm = { phrase: string; displayAs: string | null };

export type VocabularyProblem = { line: number; text: string; error: string };

export type ParsedVocabulary = {
	terms: VocabularyTerm[];
	problems: VocabularyProblem[];
};

const SEPARATOR = /\s*(?:->|=>|→)\s*/;
const HAN = /\p{Script=Han}/u;

/**
 * Transcribe's table format: no spaces in a phrase (words are joined with
 * hyphens), no digits (they are spelled out, with the digits in DisplayAs),
 * and only letters, apostrophes, hyphens and periods.
 */
function toPhrase(spoken: string): { phrase: string } | { error: string } {
	const phrase = spoken.trim().replace(/\s+/g, "-");
	if (/\d/.test(phrase)) {
		return {
			error:
				"Write numbers as they are spoken and put the digits after ->, e.g. 五-G -> 5G or G.P.T.-four -> GPT-4",
		};
	}
	if (!/^[\p{L}\p{M}'.-]+$/u.test(phrase)) {
		return {
			error:
				"Only letters, hyphens, periods and apostrophes can be spoken; put symbols after ->, e.g. C-plus-plus -> C++",
		};
	}
	if (/^[-.']|--/.test(phrase)) {
		return { error: "A term cannot start with a symbol or repeat a hyphen" };
	}
	if (phrase.length > MAX_PHRASE_LENGTH) {
		return { error: `Keep terms under ${MAX_PHRASE_LENGTH} characters` };
	}
	return { phrase };
}

export function parseVocabulary(text: string): ParsedVocabulary {
	const terms: VocabularyTerm[] = [];
	const problems: VocabularyProblem[] = [];
	const seen = new Set<string>();
	for (const [index, raw] of text.split(/\r?\n/).entries()) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const [spoken = "", shown, ...rest] = line.split(SEPARATOR);
		if (rest.length > 0) {
			problems.push({
				line: index + 1,
				text: line,
				error: "Use one -> per line",
			});
			continue;
		}
		const result = toPhrase(spoken);
		if ("error" in result) {
			problems.push({ line: index + 1, text: line, error: result.error });
			continue;
		}
		const displayAs = shown?.trim().replace(/\s+/g, " ") || null;
		if (shown !== undefined && !displayAs) {
			problems.push({
				line: index + 1,
				text: line,
				error: "Add how it should be shown after ->",
			});
			continue;
		}
		const key = result.phrase.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		terms.push({ phrase: result.phrase, displayAs });
	}
	if (terms.length > MAX_VOCABULARY_TERMS) {
		problems.push({
			line: 0,
			text: "",
			error: `At most ${MAX_VOCABULARY_TERMS} terms; this list has ${terms.length}`,
		});
	}
	return { terms, problems };
}

const isChinese = (language: string) => language.startsWith("zh-");

export function termsForLanguage(
	terms: VocabularyTerm[],
	language: string,
): VocabularyTerm[] {
	return isChinese(language)
		? terms
		: terms.filter(
				(term) => !HAN.test(term.phrase) && !HAN.test(term.displayAs ?? ""),
			);
}

/** The table-format file Transcribe reads (SoundsLike and IPA are no longer
 * used, but the columns stay). */
export function vocabularyFile(terms: VocabularyTerm[]): string {
	const rows = terms.map(
		(term) => `${term.phrase}\t\t\t${term.displayAs ?? ""}`,
	);
	return `${["Phrase\tSoundsLike\tIPA\tDisplayAs", ...rows].join("\n")}\n`;
}

export function vocabularyFileTooLarge(file: string) {
	return new TextEncoder().encode(file).byteLength > MAX_FILE_BYTES;
}

export const vocabularyName = (orgId: string, language: string) =>
	`cap-vocab-${orgId.replace(/[^0-9a-zA-Z._-]/g, "")}-${language}`;

/**
 * Vocabularies for a live stream. With language identification Transcribe
 * Streaming fails the stream when no vocabulary matches the detected
 * language, so they are only sent when every candidate language has one.
 */
export function streamingVocabularyNames(
	languageOptions: string[],
	vocabularies: Record<string, string>,
): string[] {
	const names = languageOptions.map((language) => vocabularies[language]);
	return names.every((name): name is string => Boolean(name)) ? names : [];
}
