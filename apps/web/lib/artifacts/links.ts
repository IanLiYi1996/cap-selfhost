import { resolveCitationHref } from "@/lib/knowledge/results";
import { splitTimestampCitations } from "@/lib/video-qa/citations";

/**
 * Answers cite in two in-app forms: bare timestamps ([12:30]) in one
 * recording's Q&A and cap:// links in cross-meeting answers. Files leave the
 * app, so both become absolute links to the share page.
 */

export type LinkContext = {
	/** The instance's own address, e.g. https://cap.example.com */
	baseUrl: string;
	/** The recording bare timestamps refer to, in one recording's Q&A. */
	videoId?: string;
};

const MARKDOWN_LINK = /\[([^\]\n]*)\]\((cap:\/\/[^)\s]+)\)/g;

export function absoluteLinks(markdown: string, context: LinkContext): string {
	const base = context.baseUrl.replace(/\/+$/, "");
	const withCapLinks = markdown.replace(
		MARKDOWN_LINK,
		(_, label: string, href: string) => {
			const path = resolveCitationHref(href);
			return path ? `[${label}](${base}${path})` : label;
		},
	);
	if (!context.videoId) return withCapLinks;
	const videoId = encodeURIComponent(context.videoId);
	return splitTimestampCitations(withCapLinks)
		.map((part, index, parts) => {
			if (part.kind === "text") return part.text;
			// Already a link label: "[12:30](…)".
			const next = parts[index + 1];
			if (next?.kind === "text" && next.text.startsWith("(")) {
				return `[${part.label}]`;
			}
			return `[${part.label}](${base}/s/${videoId}?t=${part.seconds})`;
		})
		.join("");
}

export type PlainText = { text: string; sources: string[] };

const TIME_LABEL =
	/^(?:\d{1,2}:)?\d{1,2}:[0-5]\d(?:\s*[-–~]\s*(?:\d{1,2}:)?\d{1,2}:[0-5]\d)?$/;

/** Inline Markdown as plain text, for slides and cells; links become their
 * label, and their targets are collected for the speaker notes. */
export function plainText(markdown: string, context: LinkContext): PlainText {
	const sources: string[] = [];
	const text = absoluteLinks(markdown, context)
		.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
		.replace(/\[([^\]]*)\]\(([^)\s]+)\)/g, (_, label: string, url: string) => {
			sources.push(`${label}: ${url}`);
			// A bare time reads as a citation only in its brackets.
			return TIME_LABEL.test(label) ? `[${label}]` : label;
		})
		.replace(/\*\*([^*]+)\*\*/g, "$1")
		.replace(/__([^_]+)__/g, "$1")
		.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1$2")
		.replace(/`([^`]+)`/g, "$1")
		.trim();
	return { text, sources };
}
