import { appendFragment } from "@/lib/text-join";
import type { TranscriptWord } from "@/lib/transcription/words";

/**
 * An organization's fixes for words recognition keeps getting wrong, one
 * `wrong -> right` per line, applied to the transcript after it is made. The
 * custom vocabulary steers recognition; this catches what still comes out
 * wrong (homophones such as 公单 for 工单) and works with every backend.
 */

export const MAX_CORRECTIONS = 500;
const MAX_LENGTH = 100;

export type CorrectionRule = { wrong: string; right: string };

export type CorrectionProblem = { line: number; text: string; error: string };

const SEPARATOR = /\s*(?:->|=>|→)\s*/;
const LATIN_WORD = /[\p{L}\p{N}]/u;
const NO_SPACE_SCRIPT =
	/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;

export function parseCorrections(text: string): {
	rules: CorrectionRule[];
	problems: CorrectionProblem[];
} {
	const rules: CorrectionRule[] = [];
	const problems: CorrectionProblem[] = [];
	const seen = new Set<string>();
	for (const [index, raw] of text.split(/\r?\n/).entries()) {
		const line = raw.trim();
		if (!line || line.startsWith("#")) continue;
		const parts = line.split(SEPARATOR);
		const problem = (error: string) =>
			problems.push({ line: index + 1, text: line, error });
		if (parts.length !== 2) {
			problem("Write the wrong text, then ->, then the right text");
			continue;
		}
		const wrong = (parts[0] ?? "").replace(/\s+/g, " ");
		const right = (parts[1] ?? "").replace(/\s+/g, " ");
		if (!wrong || !right) {
			problem("Both sides of -> need text");
			continue;
		}
		if (wrong.length > MAX_LENGTH || right.length > MAX_LENGTH) {
			problem(`Keep each side under ${MAX_LENGTH} characters`);
			continue;
		}
		if (wrong === right) continue;
		const key = wrong.toLowerCase();
		if (seen.has(key)) {
			problem("This text already has a correction above");
			continue;
		}
		seen.add(key);
		rules.push({ wrong, right });
	}
	if (rules.length > MAX_CORRECTIONS) {
		problems.push({
			line: 0,
			text: "",
			error: `At most ${MAX_CORRECTIONS} corrections; this list has ${rules.length}`,
		});
	}
	return { rules, problems };
}

/**
 * Latin text matches whole words only, so a rule for "app" leaves "apple"
 * alone; Chinese and Japanese have no word boundaries to respect.
 */
function atBoundary(text: string, start: number, end: number) {
	const spaced = (char: string | undefined) =>
		!!char && LATIN_WORD.test(char) && !NO_SPACE_SCRIPT.test(char);
	const isWordEdge = (
		inside: string | undefined,
		outside: string | undefined,
	) => !spaced(inside) || !spaced(outside);
	return (
		isWordEdge(text[start], text[start - 1]) &&
		isWordEdge(text[end - 1], text[end])
	);
}

/**
 * Applies the rules across word boundaries: recognizers split text into
 * their own tokens, so 工单 may arrive as 公 + 单. Matched words merge into
 * the first one, spanning their combined time. Matching ignores case, and at
 * each position the longest rule wins.
 */
export function applyCorrections(
	words: TranscriptWord[],
	rules: CorrectionRule[],
): TranscriptWord[] {
	if (rules.length === 0 || words.length === 0) return words;

	let text = "";
	const owner: number[] = [];
	const wordStart: number[] = [];
	for (const [index, word] of words.entries()) {
		const joined = appendFragment(text, word.text);
		const offset = joined.length - word.text.length;
		for (let position = text.length; position < offset; position++) {
			owner.push(-1);
		}
		wordStart.push(offset);
		for (let position = 0; position < word.text.length; position++) {
			owner.push(index);
		}
		text = joined;
	}

	// Case folding that changes length (rare, e.g. İ) would misalign positions.
	const folded = text.toLowerCase();
	const lower = folded.length === text.length ? folded : text;
	const sorted = [...rules].sort((a, b) => b.wrong.length - a.wrong.length);
	const result: TranscriptWord[] = [];
	let nextWord = 0;
	let position = 0;
	while (position < text.length) {
		const first = owner[position] ?? -1;
		const rule =
			first >= 0
				? sorted.find(
						(candidate) =>
							lower.startsWith(candidate.wrong.toLowerCase(), position) &&
							atBoundary(text, position, position + candidate.wrong.length),
					)
				: undefined;
		const end = rule ? position + rule.wrong.length : position;
		const last = rule ? (owner[end - 1] ?? -1) : -1;
		if (!rule || last < 0) {
			position++;
			continue;
		}

		while (nextWord < first) result.push(words[nextWord++] as TranscriptWord);
		const firstWord = words[first] as TranscriptWord;
		const lastWord = words[last] as TranscriptWord;
		const prefix = firstWord.text.slice(0, position - (wordStart[first] ?? 0));
		const suffix = lastWord.text.slice(end - (wordStart[last] ?? 0));
		result.push({
			...firstWord,
			text: `${prefix}${rule.right}${suffix}`,
			end: lastWord.end,
		});
		nextWord = last + 1;
		// The rest of the last word was carried over whole; continue after it.
		position = (wordStart[last] ?? 0) + lastWord.text.length;
	}
	while (nextWord < words.length)
		result.push(words[nextWord++] as TranscriptWord);
	return result;
}
