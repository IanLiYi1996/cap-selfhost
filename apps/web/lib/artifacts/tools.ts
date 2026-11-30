import type { User } from "@cap/web-domain";
import { type ToolSet, tool } from "ai";
import { start } from "workflow/api";
import { z } from "zod";
import { artifactPreviewWorkflow } from "@/workflows/artifact-preview";
import type { ImageSource, ResolvedImage } from "./images";
import type { LinkContext } from "./links";
import { PYTHON, type PythonSandbox } from "./python";
import { renderDocument } from "./render";
import { artifactFileName, checkSpec, documentSpecSchema } from "./spec";
import {
	type ArtifactContext,
	type ArtifactMeta,
	artifactBucket,
	artifactKindFor,
	isPreviewable,
	loadArtifactMeta,
	loadArtifactSpec,
	saveArtifact,
} from "./store";

export const ARTIFACT_INSTRUCTIONS = `Files:
- When the user asks for a file (slides, a deck, a report, a Word document, a spreadsheet, minutes, a Markdown summary) or to export or download something, build it with create_document after gathering what goes in it. Do not paste a whole document into the chat instead.
- Write the content in the language of the user's request. Keep citations in the content: timestamps like [12:30] and cap:// links become links in the file, and slide sources go into the speaker notes.
- Slides: one idea per slide, at most six short bullets, a title slide first. Use image slides for screens and pages that matter (refs from your tools), chart slides for numbers, table slides for lists of items, owners and dates.
- To change a file, call read_document with its id, edit the spec and call create_document again with basedOn set to that id.
- After creating a file, link it in your answer exactly as [<file name>](cap://artifact/<id>) and say in one or two sentences what is in it.`;

export const PYTHON_INSTRUCTIONS = `Python:
- run_python runs code in an isolated sandbox with no internet: pandas, numpy, matplotlib, seaborn, openpyxl, xlsxwriter, python-pptx, python-docx and reportlab are installed. Use it to count, compare or aggregate data you have gathered, to draw charts the slide charts cannot, or to produce a file create_document cannot.
- Pass the data in inputs (CSV or JSON text); the code reads it from input/<name>. Save results to output/: a PNG chart becomes the image ref python:<file name> for create_document and is shown to you; .xlsx, .docx, .pptx, .pdf and .csv files in output/ become downloadable files, linked the same way as create_document files.
- Print short summaries of results, not whole tables. Chinese text in matplotlib works as is.`;

const imageRefFor = (name: string) => `python:${name}`;

function withPythonImages(
	images: ImageSource,
	python: PythonSandbox | null,
): ImageSource {
	if (!python) return images;
	return {
		load: async (ref) => {
			if (ref.startsWith("python:")) {
				return python.images.get(ref.slice("python:".length)) ?? null;
			}
			return images.load(ref);
		},
		href: (ref) => (ref.startsWith("python:") ? null : images.href(ref)),
	};
}

const describe = (meta: ArtifactMeta) => ({
	artifactId: meta.id,
	fileName: meta.fileName,
	kind: meta.kind,
	parts: meta.parts,
	revision: meta.revision,
	link: `[${meta.fileName}](cap://artifact/${meta.id})`,
});

export function createArtifactTools(options: {
	userId: User.UserId;
	images: ImageSource;
	links: LinkContext;
	context: ArtifactContext;
	python: PythonSandbox | null;
}): ToolSet {
	const { userId, links, context, python } = options;
	const images = withPythonImages(options.images, python);
	let created = 0;

	const queuePreview = (meta: ArtifactMeta) => {
		if (meta.preview.status !== "pending") return;
		void start(artifactPreviewWorkflow, [
			{ userId, artifactId: meta.id },
		]).catch((error) =>
			console.error(`[artifacts] preview of ${meta.id} not queued`, error),
		);
	};

	const tools: ToolSet = {
		create_document: tool({
			description:
				"Create a downloadable file: markdown, docx (Word), pptx (PowerPoint slides) or xlsx (Excel). Describe the content; the server lays it out. Returns the file's id and the link to put in your answer.",
			inputSchema: documentSpecSchema,
			execute: async (spec) => {
				created += 1;
				if (created > 8)
					return { error: "File limit reached for this answer." };
				const problem = checkSpec(spec);
				if (!problem.ok) return { error: problem.error };
				const bucket = await artifactBucket(userId);
				const basedOn = spec.basedOn
					? await loadArtifactMeta(bucket, userId, spec.basedOn)
					: null;
				try {
					const rendered = await renderDocument(spec, images, links);
					const meta = await saveArtifact({
						bucket,
						userId,
						title: spec.title,
						kind: spec.format,
						fileName: artifactFileName(
							spec.fileName || spec.title,
							spec.format,
						),
						contentType: rendered.contentType,
						data: rendered.data,
						parts: rendered.parts,
						context,
						spec,
						basedOn,
						previewable: isPreviewable(spec.format),
					});
					queuePreview(meta);
					console.log(
						`[artifacts] ${userId} ${meta.kind} ${meta.id} (${meta.size} bytes, ${meta.parts ?? "-"} parts)`,
					);
					return describe(meta);
				} catch (error) {
					console.error("[artifacts] render failed", error);
					return {
						error: "The file could not be built. Simplify it and try again.",
					};
				}
			},
		}),

		read_document: tool({
			description:
				"Read the spec of a file you created earlier (from its cap://artifact/<id> link), to revise it with create_document and basedOn.",
			inputSchema: z.object({ artifactId: z.string() }),
			execute: async ({ artifactId }) => {
				const bucket = await artifactBucket(userId);
				const spec = await loadArtifactSpec(bucket, userId, artifactId);
				return (
					spec ?? {
						error:
							"No such file of yours, or it was not made with create_document.",
					}
				);
			},
		}),
	};

	if (python) {
		tools.run_python = tool({
			description:
				"Run Python in an isolated sandbox without internet, for analysis, charts and custom files. See the Python instructions.",
			inputSchema: z.object({
				code: z.string().min(1).max(30_000),
				inputs: z
					.array(z.object({ name: z.string().max(120), content: z.string() }))
					.max(10)
					.optional()
					.describe("Data files the code reads from input/<name>"),
			}),
			execute: async ({ code, inputs }) => {
				if (python.runs >= PYTHON.MAX_RUNS) {
					return {
						error: "run_python limit reached for this answer.",
						images: [],
					};
				}
				const size = (inputs ?? []).reduce(
					(sum, input) => sum + input.content.length,
					0,
				);
				if (size > PYTHON.MAX_INPUT_BYTES) {
					return { error: "Inputs are too large; pass a summary.", images: [] };
				}
				try {
					const run = await python.run(code, inputs ?? []);
					const files = [];
					if (run.files.length > 0) {
						const bucket = await artifactBucket(userId);
						for (const file of run.files) {
							const { kind, contentType } = artifactKindFor(file.name);
							const meta = await saveArtifact({
								bucket,
								userId,
								title: file.name,
								kind,
								fileName: file.name,
								contentType,
								data: file.data,
								parts: null,
								context,
								previewable: isPreviewable(kind),
							});
							queuePreview(meta);
							files.push(describe(meta));
						}
					}
					return {
						exitCode: run.exitCode,
						stdout: run.stdout,
						stderr: run.stderr,
						error: run.error,
						images: run.images.map(({ name, image }) => ({
							ref: imageRefFor(name),
							image,
						})),
						files,
					};
				} catch (error) {
					console.error("[artifacts] run_python failed", error);
					return {
						error: "The sandbox could not run this code. Try again.",
						images: [],
					};
				}
			},
			toModelOutput: ({ output }) => {
				const { images: produced = [], ...rest } = output as {
					images?: { ref: string; image: ResolvedImage }[];
				} & Record<string, unknown>;
				return {
					type: "content",
					value: [
						{
							type: "text",
							text: JSON.stringify({
								...rest,
								images: produced.map((item) => item.ref),
							}),
						},
						...produced.slice(0, PYTHON.IMAGES_TO_MODEL).flatMap((item) => [
							{ type: "text" as const, text: item.ref },
							{
								type: "file" as const,
								data: { type: "data" as const, data: item.image.data },
								mediaType: item.image.mediaType,
							},
						]),
					],
				};
			},
		});
	}

	return tools;
}
