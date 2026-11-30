import { z } from "zod";

/**
 * What the Q&A model fills in to create a file. The model never writes file
 * bytes: it describes the document and the server renders it, so every file
 * gets the same layout, fonts and link handling.
 */

export const ARTIFACT_FORMATS = ["markdown", "docx", "pptx", "xlsx"] as const;
export type ArtifactFormat = (typeof ARTIFACT_FORMATS)[number];

const text = (max: number) => z.string().max(max);

const imageRef = z.object({
	ref: text(200).describe(
		"Which image: a ref from your tools (a search result like S1R3, frame@<seconds>, material:<file name>#<page>, or python:<file name> from run_python)",
	),
	caption: text(300).optional(),
});

const bullet = z.union([
	text(600),
	z.object({ text: text(600), level: z.number().int().min(0).max(2) }),
]);

export const slideSchema = z.object({
	layout: z
		.enum([
			"title",
			"section",
			"bullets",
			"two_column",
			"image",
			"chart",
			"table",
			"quote",
		])
		.describe(
			"title: cover. section: divider. bullets: title + points. two_column: two lists side by side. image: a screenshot or page with bullets beside it. chart: a native chart. table: rows. quote: one statement and its source.",
		),
	title: text(200),
	subtitle: text(300).optional(),
	bullets: z.array(bullet).max(12).optional(),
	left: z
		.object({ heading: text(120).optional(), bullets: z.array(bullet).max(10) })
		.optional(),
	right: z
		.object({ heading: text(120).optional(), bullets: z.array(bullet).max(10) })
		.optional(),
	image: imageRef.optional(),
	chart: z
		.object({
			type: z.enum(["bar", "column", "line", "pie", "doughnut"]),
			categories: z.array(text(80)).min(1).max(40),
			series: z
				.array(
					z.object({
						name: text(80),
						values: z.array(z.number()).min(1).max(40),
					}),
				)
				.min(1)
				.max(8),
			unit: text(30).optional(),
		})
		.optional(),
	table: z
		.object({
			headers: z.array(text(120)).min(1).max(8),
			rows: z.array(z.array(text(400)).max(8)).max(60),
		})
		.optional(),
	quote: z.object({ text: text(600), source: text(200).optional() }).optional(),
	notes: text(4000)
		.optional()
		.describe(
			"Speaker notes; put the sources (meeting and time, document and page) here",
		),
});

export type SlideSpec = z.infer<typeof slideSchema>;

export const sheetSchema = z.object({
	name: text(31),
	headers: z.array(text(120)).min(1).max(30),
	rows: z
		.array(
			z.array(z.union([z.string().max(2000), z.number(), z.null()])).max(30),
		)
		.max(5000),
});

export type SheetSpec = z.infer<typeof sheetSchema>;

export const documentSpecSchema = z.object({
	format: z.enum(ARTIFACT_FORMATS),
	title: text(200).min(1),
	fileName: text(120)
		.optional()
		.describe("File name without extension; defaults to the title"),
	basedOn: z
		.string()
		.max(64)
		.optional()
		.describe(
			"The artifact id this revises, so it becomes a new version of it",
		),
	markdown: text(200_000)
		.optional()
		.describe(
			"For markdown and docx: the document in Markdown (headings, lists, tables, bold, links). Images as ![caption](ref).",
		),
	slides: z.array(slideSchema).min(1).max(60).optional(),
	sheets: z.array(sheetSchema).min(1).max(20).optional(),
});

export type DocumentSpec = z.infer<typeof documentSpecSchema>;

export type SpecProblem = { ok: true } | { ok: false; error: string };

/** What zod cannot say about a spec: which part each format needs. */
export function checkSpec(spec: DocumentSpec): SpecProblem {
	if (
		(spec.format === "markdown" || spec.format === "docx") &&
		!spec.markdown?.trim()
	) {
		return { ok: false, error: `${spec.format} needs markdown content.` };
	}
	if (spec.format === "pptx" && !spec.slides?.length) {
		return { ok: false, error: "pptx needs slides." };
	}
	if (spec.format === "xlsx" && !spec.sheets?.length) {
		return { ok: false, error: "xlsx needs sheets." };
	}
	for (const [index, slide] of (spec.slides ?? []).entries()) {
		if (slide.layout === "chart" && !slide.chart) {
			return {
				ok: false,
				error: `Slide ${index + 1} is a chart slide without chart data.`,
			};
		}
		if (slide.layout === "table" && !slide.table) {
			return {
				ok: false,
				error: `Slide ${index + 1} is a table slide without a table.`,
			};
		}
		if (slide.layout === "image" && !slide.image) {
			return {
				ok: false,
				error: `Slide ${index + 1} is an image slide without an image.`,
			};
		}
		for (const series of slide.chart?.series ?? []) {
			if (series.values.length !== slide.chart?.categories.length) {
				return {
					ok: false,
					error: `Slide ${index + 1}: series "${series.name}" has ${series.values.length} values for ${slide.chart?.categories.length} categories.`,
				};
			}
		}
	}
	return { ok: true };
}

export const FORMAT_FILE: Record<
	ArtifactFormat,
	{ extension: string; contentType: string }
> = {
	markdown: { extension: "md", contentType: "text/markdown; charset=utf-8" },
	docx: {
		extension: "docx",
		contentType:
			"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
	},
	pptx: {
		extension: "pptx",
		contentType:
			"application/vnd.openxmlformats-officedocument.presentationml.presentation",
	},
	xlsx: {
		extension: "xlsx",
		contentType:
			"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
	},
};

/** A file name that works on every OS, keeping CJK. */
export function artifactFileName(base: string, format: ArtifactFormat): string {
	const printable = [...base]
		.map((char) => ((char.codePointAt(0) ?? 0) < 32 ? " " : char))
		.join("");
	const cleaned = printable
		.replace(/[\\/:*?"<>|]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 100)
		.replace(/^\.+/, "");
	return `${cleaned || "document"}.${FORMAT_FILE[format].extension}`;
}
