import { generateText } from "ai";
import { pinyin } from "pinyin-pro";
import { isAiConfigured } from "@/lib/ai/provider";
import { runWithAiProviders } from "@/lib/ai/run";
import { appendFragment } from "@/lib/text-join";
import { applyCorrections } from "@/lib/transcript-corrections";
import type { TranscriptWord } from "@/lib/transcription/words";

/**
 * A model proofreads the transcript for words recognition misheard, and only
 * fixes that sound like what was heard are applied: a Chinese fix must be
 * close in pinyin (homophones such as 公单 for 工单, 章威 for 张伟), a Latin
 * one a near spelling. Anything that would change the meaning is dropped, so
 * a confident but wrong model cannot rewrite what people said. The same
 * gate is used by the open-source Cicada meeting notes app.
 */

const MIN_CONFIDENCE = 0.6;
const LATIN_CONFIDENCE = 0.8;
const PINYIN_SIMILARITY = 0.75;
const GLOSSARY_PINYIN_SIMILARITY = 0.5;
const MAX_SPELLING_DISTANCE = 2;
const BATCH_LINES = 60;
const CONTEXT_LINES = 3;
const MAX_BATCHES = 40;
const LINE_MAX_CHARS = 80;

const HAN_ONLY = /^\p{Script=Han}+$/u;
const LATIN_ONLY = /^[A-Za-z0-9][A-Za-z0-9 .'-]*$/;
const SENTENCE_END = /[。！？!?.]$/;

export interface TranscriptLine {
	text: string;
	/** Word indexes [from, to). */
	from: number;
	to: number;
}

/** Sentences (or speaker turns, or 80 characters) of the word list. */
export function transcriptLines(words: TranscriptWord[]): TranscriptLine[] {
	const lines: TranscriptLine[] = [];
	let text = "";
	let from = 0;
	words.forEach((word, index) => {
		const speakerChanged =
			index > from &&
			(words[index - 1]?.speaker ?? null) !== (word.speaker ?? null);
		if (speakerChanged && text) {
			lines.push({ text, from, to: index });
			text = "";
			from = index;
		}
		text = appendFragment(text, word.text);
		if (SENTENCE_END.test(word.text) || text.length >= LINE_MAX_CHARS) {
			lines.push({ text, from, to: index + 1 });
			text = "";
			from = index + 1;
		}
	});
	if (text) lines.push({ text, from, to: words.length });
	return lines;
}

export function trimCommon(a: string, b: string): [string, string] {
	const left = [...a];
	const right = [...b];
	let start = 0;
	while (
		start < left.length &&
		start < right.length &&
		left[start] === right[start]
	) {
		start++;
	}
	let end = 0;
	while (
		end < left.length - start &&
		end < right.length - start &&
		left[left.length - 1 - end] === right[right.length - 1 - end]
	) {
		end++;
	}
	return [
		left.slice(start, left.length - end).join(""),
		right.slice(start, right.length - end).join(""),
	];
}

const finalOf = (value: string) =>
	value.endsWith("ng") ? value.slice(0, -1) : value;

/** Per character, half for the initial and half for the final (n and ng
 * alike); 0 for strings of different lengths. */
export function pinyinSimilarity(a: string, b: string): number {
	const left = [...a];
	const right = [...b];
	if (left.length === 0 || left.length !== right.length) return 0;
	const initials = (text: string) =>
		pinyin(text, { pattern: "initial", type: "array" });
	const finals = (text: string) =>
		pinyin(text, { pattern: "final", toneType: "none", type: "array" });
	const [ia, ib, fa, fb] = [initials(a), initials(b), finals(a), finals(b)];
	let score = 0;
	for (let i = 0; i < left.length; i++) {
		if (ia[i] === ib[i]) score++;
		if (finalOf(fa[i] ?? "") === finalOf(fb[i] ?? "")) score++;
	}
	return score / (2 * left.length);
}

function editDistance(a: string, b: string): number {
	let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (let i = 1; i <= a.length; i++) {
		const current = [i];
		for (let j = 1; j <= b.length; j++) {
			current[j] = Math.min(
				(previous[j] ?? 0) + 1,
				(current[j - 1] ?? 0) + 1,
				(previous[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		previous = current;
	}
	return previous[b.length] ?? 0;
}

/** Whether a proposed fix only corrects how something was heard. Judged on
 * the differing part (陈金→陈京 as 金→京). */
export function acceptFix(
	line: string,
	from: string,
	to: string,
	confidence: number,
	glossary: ReadonlySet<string> = new Set(),
): boolean {
	if (!from || !to || !line.includes(from)) return false;
	if (!(confidence >= MIN_CONFIDENCE)) return false;
	const [a, b] = trimCommon(from, to);
	if (a === b) return false;
	// The organization's own spelling of a term is trusted further: a
	// confident fix to it may sound less alike (工商师 to 工程师) or replace
	// what Chinese recognition made of an English term (A级 to Agent).
	const toGlossary =
		confidence >= LATIN_CONFIDENCE &&
		(glossary.has(to.toLowerCase()) || glossary.has(b.toLowerCase()));
	if (HAN_ONLY.test(a) && HAN_ONLY.test(b)) {
		if (pinyinSimilarity(a, b) >= PINYIN_SIMILARITY) return true;
		// Judged on the whole words: 工商师 and 工程师 share two of three.
		return (
			toGlossary &&
			HAN_ONLY.test(from) &&
			HAN_ONLY.test(to) &&
			pinyinSimilarity(from, to) >= GLOSSARY_PINYIN_SIMILARITY
		);
	}
	if (toGlossary && LATIN_ONLY.test(to)) return true;
	// Latin spellings are judged as whole words: Kevn and Kevin differ by an
	// inserted letter, which trimming would reduce to nothing.
	return (
		LATIN_ONLY.test(from) &&
		LATIN_ONLY.test(to) &&
		confidence >= LATIN_CONFIDENCE &&
		editDistance(from.toLowerCase(), to.toLowerCase()) <= MAX_SPELLING_DISTANCE
	);
}

const INSTRUCTIONS = `You proofread a speech recognition transcript of a meeting. Report only words the recognizer misheard; never rewrite sentences.
Report two kinds of errors only:
1. A word heard as a similar-sounding different word (a name 章威 that should be 张伟, 公单 that should be 工单).
2. A name or term broken into an odd spelling (open eye for OpenAI).
Do not touch filler words, punctuation, word order or style. Leave out anything you are not sure about.
"from" must appear exactly in that line. Answer only JSON:
{"fixes": [{"line": "L12", "from": "text as in the line", "to": "what it should be", "confidence": 0.0-1.0}]}
With nothing to fix, answer {"fixes": []}.`;

export function wordFixPrompt(input: {
	title: string;
	glossary: string[];
	before: string[];
	batch: string[];
	after: string[];
}): string {
	return [
		INSTRUCTIONS,
		`Title: ${input.title || "(none)"}`,
		input.glossary.length > 0
			? `How this organization writes its names and terms:\n${input.glossary.slice(0, 200).join("\n")}`
			: "",
		input.before.length > 0
			? `-- Lines before (context only, do not report) --\n${input.before.join("\n")}`
			: "",
		`-- Lines to check --\n${input.batch.join("\n")}`,
		input.after.length > 0
			? `-- Lines after (context only, do not report) --\n${input.after.join("\n")}`
			: "",
	]
		.filter(Boolean)
		.join("\n\n");
}

type Proposal = { line: number; from: string; to: string; confidence: number };

/** The first complete JSON object in the text; models sometimes add a
 * second one or a remark after it. */
function firstJsonObject(text: string): string {
	const start = text.indexOf("{");
	if (start < 0) throw new Error("no JSON in the answer");
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const character = text[i];
		if (inString) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') inString = false;
			continue;
		}
		if (character === '"') inString = true;
		else if (character === "{") depth++;
		else if (character === "}" && --depth === 0) {
			return text.slice(start, i + 1);
		}
	}
	throw new Error("incomplete JSON in the answer");
}

export function parseProposals(text: string): Proposal[] {
	const data = JSON.parse(firstJsonObject(text)) as { fixes?: unknown };
	if (!Array.isArray(data.fixes)) throw new Error("no fixes array");
	return data.fixes.flatMap((fix) => {
		if (!fix || typeof fix !== "object") return [];
		const record = fix as Record<string, unknown>;
		const line = String(record.line ?? "").match(/^\s*L?(\d+)\s*$/);
		if (!line?.[1]) return [];
		return [
			{
				line: Number(line[1]),
				from: String(record.from ?? ""),
				to: String(record.to ?? ""),
				confidence: Number(record.confidence),
			},
		];
	});
}

/**
 * The words with the accepted fixes applied, each only within the line it
 * was proposed for. Any failure leaves the words as they were.
 */
export async function fixMisheardWords(
	words: TranscriptWord[],
	context: { title: string; glossary: string[] },
): Promise<{ words: TranscriptWord[]; fixes: number }> {
	if (words.length === 0 || !isAiConfigured("generation")) {
		return { words, fixes: 0 };
	}
	const lines = transcriptLines(words);
	const glossary = new Set(context.glossary.map((term) => term.toLowerCase()));
	const numbered = lines.map((line, index) => `L${index + 1} ${line.text}`);
	const accepted = new Map<number, { wrong: string; right: string }[]>();
	let failed = 0;
	for (
		let start = 0, batch = 0;
		start < lines.length && batch < MAX_BATCHES;
		start += BATCH_LINES, batch++
	) {
		const end = Math.min(start + BATCH_LINES, lines.length);
		const prompt = wordFixPrompt({
			title: context.title,
			glossary: context.glossary,
			before: numbered.slice(Math.max(0, start - CONTEXT_LINES), start),
			batch: numbered.slice(start, end),
			after: numbered.slice(end, end + CONTEXT_LINES),
		});
		let proposals: Proposal[];
		try {
			proposals = await runWithAiProviders("generation", async (selection) =>
				parseProposals(
					(
						await generateText({
							model: selection.model(),
							prompt,
							maxOutputTokens: 4_000,
						})
					).text,
				),
			);
		} catch (error) {
			// One unusable answer costs its own lines only.
			failed++;
			console.warn(
				`[word-fixes] lines ${start + 1}-${end} kept as heard`,
				error instanceof Error ? error.message : error,
			);
			continue;
		}
		for (const proposal of proposals) {
			const index = proposal.line - 1;
			const line = lines[index];
			if (index < start || index >= end || !line) continue;
			if (
				!acceptFix(
					line.text,
					proposal.from,
					proposal.to,
					proposal.confidence,
					glossary,
				)
			) {
				continue;
			}
			const list = accepted.get(index) ?? [];
			list.push({ wrong: proposal.from, right: proposal.to });
			accepted.set(index, list);
		}
	}
	if (failed > 0) {
		console.warn(`[word-fixes] ${failed} batch(es) of lines kept as heard`);
	}

	if (accepted.size === 0) return { words, fixes: 0 };
	const fixed: TranscriptWord[] = [];
	let fixes = 0;
	lines.forEach((line, index) => {
		const slice = words.slice(line.from, line.to);
		const rules = accepted.get(index);
		if (rules) fixes += rules.length;
		fixed.push(...(rules ? applyCorrections(slice, rules) : slice));
	});
	return { words: fixed, fixes };
}
