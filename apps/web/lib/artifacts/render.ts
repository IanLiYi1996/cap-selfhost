import ExcelJS from "exceljs";
import type { ImageSource } from "./images";
import { absoluteLinks, type LinkContext, plainText } from "./links";
import { renderDocx } from "./render-docx";
import { renderPptx } from "./render-pptx";
import { type DocumentSpec, FORMAT_FILE } from "./spec";

export type RenderedFile = {
	data: Uint8Array;
	contentType: string;
	/** Slides, sheets, or null for flowing documents. */
	parts: number | null;
};

/** Images in a Markdown download become links to where they came from. */
export function renderMarkdown(
	spec: DocumentSpec,
	images: ImageSource,
	links: LinkContext,
): string {
	const withImages = (spec.markdown ?? "").replace(
		/!\[([^\]]*)\]\(([^)\s]+)\)/g,
		(_, caption: string, ref: string) => {
			const href = images.href(ref);
			return href ? `[${caption || "image"}](${href})` : caption;
		},
	);
	const body = absoluteLinks(withImages, links).trim();
	return body.startsWith("# ") ? `${body}\n` : `# ${spec.title}\n\n${body}\n`;
}

/** Display width of a cell, counting CJK as two columns. */
const cellWidth = (value: unknown) =>
	[...String(value ?? "")].reduce(
		(width, char) => width + (/[⺀-￿]/.test(char) ? 2 : 1),
		0,
	);

export async function renderXlsx(
	spec: DocumentSpec,
	links: LinkContext,
): Promise<Uint8Array> {
	const workbook = new ExcelJS.Workbook();
	workbook.creator = "Cap";
	workbook.title = spec.title;
	const used = new Set<string>();
	for (const sheet of spec.sheets ?? []) {
		let name =
			sheet.name
				.replace(/[\\/?*[\]:]/g, " ")
				.trim()
				.slice(0, 31) || "Sheet";
		for (let n = 2; used.has(name); n++) name = `${name.slice(0, 28)} ${n}`;
		used.add(name);
		const worksheet = workbook.addWorksheet(name, {
			views: [{ state: "frozen", ySplit: 1 }],
		});
		const cell = (value: string | number | null) =>
			typeof value === "string" ? plainText(value, links).text : value;
		worksheet.addRow(sheet.headers.map((header) => cell(header)));
		for (const row of sheet.rows) {
			worksheet.addRow(
				sheet.headers.map((_, index) => cell(row[index] ?? null)),
			);
		}
		const header = worksheet.getRow(1);
		header.font = { bold: true, color: { argb: "FFFFFFFF" } };
		header.fill = {
			type: "pattern",
			pattern: "solid",
			fgColor: { argb: "FF2563EB" },
		};
		worksheet.autoFilter = {
			from: { row: 1, column: 1 },
			to: { row: 1, column: sheet.headers.length },
		};
		sheet.headers.forEach((_, index) => {
			const column = worksheet.getColumn(index + 1);
			let width = 8;
			column.eachCell({ includeEmpty: false }, (c) => {
				width = Math.max(width, Math.min(60, cellWidth(c.value) + 2));
			});
			column.width = width;
			column.alignment = { vertical: "top", wrapText: true };
		});
	}
	return new Uint8Array(await workbook.xlsx.writeBuffer());
}

export async function renderDocument(
	spec: DocumentSpec,
	images: ImageSource,
	links: LinkContext,
): Promise<RenderedFile> {
	const contentType = FORMAT_FILE[spec.format].contentType;
	switch (spec.format) {
		case "markdown":
			return {
				data: new TextEncoder().encode(renderMarkdown(spec, images, links)),
				contentType,
				parts: null,
			};
		case "docx":
			return {
				data: await renderDocx(spec, images, links),
				contentType,
				parts: null,
			};
		case "pptx":
			return {
				data: await renderPptx(spec, images, links),
				contentType,
				parts: spec.slides?.length ?? 0,
			};
		case "xlsx":
			return {
				data: await renderXlsx(spec, links),
				contentType,
				parts: spec.sheets?.length ?? 0,
			};
	}
}
