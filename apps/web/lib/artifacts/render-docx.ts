import {
	AlignmentType,
	BorderStyle,
	Document,
	ExternalHyperlink,
	HeadingLevel,
	ImageRun,
	LevelFormat,
	Packer,
	Paragraph,
	ShadingType,
	Table,
	TableCell,
	TableRow,
	TextRun,
	WidthType,
} from "docx";
import { marked, type Token, type Tokens } from "marked";
import { fitInside, type ImageSource } from "./images";
import { absoluteLinks, type LinkContext } from "./links";
import type { DocumentSpec } from "./spec";

const FONT = {
	ascii: "Calibri",
	hAnsi: "Calibri",
	eastAsia: "Microsoft YaHei",
};
const ACCENT = "2563EB";
/** Usable width of an A4 page with 1" margins, in pixels at 96 dpi. */
const MAX_IMAGE_WIDTH = 600;
const MAX_IMAGE_HEIGHT = 700;

type Inline = TextRun | ExternalHyperlink | ImageRun;
type Block = Paragraph | Table;

type Style = {
	bold?: boolean;
	italics?: boolean;
	code?: boolean;
	strike?: boolean;
};

const HEADINGS = [
	HeadingLevel.HEADING_1,
	HeadingLevel.HEADING_2,
	HeadingLevel.HEADING_3,
	HeadingLevel.HEADING_4,
	HeadingLevel.HEADING_5,
	HeadingLevel.HEADING_6,
];

const decode = (text: string) =>
	text
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&");

export async function renderDocx(
	spec: DocumentSpec,
	images: ImageSource,
	links: LinkContext,
): Promise<Uint8Array> {
	const markdown = absoluteLinks(spec.markdown ?? "", links);
	const tokens = marked.lexer(markdown);

	const image = async (ref: string, alt: string): Promise<Inline[]> => {
		const loaded = await images.load(ref).catch(() => null);
		if (!loaded)
			return [new TextRun({ text: `[${alt || ref}]`, italics: true })];
		const size = fitInside(
			loaded,
			Math.min(MAX_IMAGE_WIDTH, loaded.width),
			MAX_IMAGE_HEIGHT,
		);
		return [
			new ImageRun({
				type: loaded.mediaType === "image/png" ? "png" : "jpg",
				data: loaded.data,
				transformation: {
					width: Math.round(size.w),
					height: Math.round(size.h),
				},
				altText: {
					name: alt || ref,
					description: alt || ref,
					title: alt || ref,
				},
			}),
		];
	};

	const inline = async (
		items: Token[] | undefined,
		style: Style = {},
	): Promise<Inline[]> => {
		const runs: Inline[] = [];
		for (const token of items ?? []) {
			switch (token.type) {
				case "strong":
					runs.push(
						...(await inline((token as Tokens.Strong).tokens, {
							...style,
							bold: true,
						})),
					);
					break;
				case "em":
					runs.push(
						...(await inline((token as Tokens.Em).tokens, {
							...style,
							italics: true,
						})),
					);
					break;
				case "del":
					runs.push(
						...(await inline((token as Tokens.Del).tokens, {
							...style,
							strike: true,
						})),
					);
					break;
				case "codespan":
					runs.push(
						new TextRun({
							text: decode((token as Tokens.Codespan).text),
							font: "Consolas",
							shading: {
								type: ShadingType.CLEAR,
								fill: "F1F5F9",
								color: "auto",
							},
						}),
					);
					break;
				case "br":
					runs.push(new TextRun({ text: "", break: 1 }));
					break;
				case "link": {
					const link = token as Tokens.Link;
					const label = decode(link.text);
					runs.push(
						/^https?:\/\//.test(link.href)
							? new ExternalHyperlink({
									link: link.href,
									children: [
										new TextRun({ text: label, style: "Hyperlink", ...style }),
									],
								})
							: new TextRun({ text: label, ...style }),
					);
					break;
				}
				case "image": {
					const img = token as Tokens.Image;
					runs.push(...(await image(img.href, img.text)));
					break;
				}
				case "text": {
					const text = token as Tokens.Text;
					if (text.tokens?.length)
						runs.push(...(await inline(text.tokens, style)));
					else runs.push(new TextRun({ text: decode(text.text), ...style }));
					break;
				}
				case "escape":
					runs.push(
						new TextRun({
							text: decode((token as Tokens.Escape).text),
							...style,
						}),
					);
					break;
				default:
					if ("text" in token && typeof token.text === "string") {
						runs.push(new TextRun({ text: decode(token.text), ...style }));
					}
			}
		}
		return runs;
	};

	const list = async (token: Tokens.List, level: number): Promise<Block[]> => {
		const blocks: Block[] = [];
		for (const item of token.items) {
			const first: Inline[] = [];
			const nested: Block[] = [];
			for (const child of item.tokens) {
				if (child.type === "list") {
					nested.push(
						...(await list(child as Tokens.List, Math.min(level + 1, 2))),
					);
				} else if (child.type === "text" || child.type === "paragraph") {
					first.push(
						...(await inline((child as Tokens.Text).tokens ?? [child])),
					);
				}
			}
			blocks.push(
				new Paragraph({
					children: first,
					...(token.ordered
						? { numbering: { reference: "ordered", level } }
						: { bullet: { level } }),
				}),
				...nested,
			);
		}
		return blocks;
	};

	const cell = async (tokens: Token[], header: boolean) =>
		new TableCell({
			children: [
				new Paragraph({
					children: await inline(tokens, header ? { bold: true } : {}),
				}),
			],
			shading: header
				? { type: ShadingType.CLEAR, fill: "DBEAFE", color: "auto" }
				: undefined,
		});

	const blocks = async (items: Token[]): Promise<Block[]> => {
		const out: Block[] = [];
		for (const token of items) {
			switch (token.type) {
				case "heading": {
					const heading = token as Tokens.Heading;
					out.push(
						new Paragraph({
							heading: HEADINGS[Math.min(heading.depth, 6) - 1],
							children: await inline(heading.tokens),
						}),
					);
					break;
				}
				case "paragraph":
					out.push(
						new Paragraph({
							children: await inline((token as Tokens.Paragraph).tokens),
							spacing: { after: 120 },
						}),
					);
					break;
				case "list":
					out.push(...(await list(token as Tokens.List, 0)));
					break;
				case "blockquote":
					for (const child of (token as Tokens.Blockquote).tokens) {
						if (child.type !== "paragraph") {
							out.push(...(await blocks([child])));
							continue;
						}
						out.push(
							new Paragraph({
								children: await inline((child as Tokens.Paragraph).tokens, {
									italics: true,
								}),
								indent: { left: 360 },
								border: {
									left: {
										style: BorderStyle.SINGLE,
										size: 12,
										color: ACCENT,
										space: 8,
									},
								},
							}),
						);
					}
					break;
				case "code":
					for (const line of (token as Tokens.Code).text.split("\n")) {
						out.push(
							new Paragraph({
								children: [
									new TextRun({ text: line, font: "Consolas", size: 18 }),
								],
								shading: {
									type: ShadingType.CLEAR,
									fill: "F1F5F9",
									color: "auto",
								},
							}),
						);
					}
					break;
				case "table": {
					const table = token as Tokens.Table;
					out.push(
						new Table({
							width: { size: 100, type: WidthType.PERCENTAGE },
							rows: [
								new TableRow({
									tableHeader: true,
									children: await Promise.all(
										table.header.map((header) => cell(header.tokens, true)),
									),
								}),
								...(await Promise.all(
									table.rows.map(
										async (row) =>
											new TableRow({
												children: await Promise.all(
													row.map((entry) => cell(entry.tokens, false)),
												),
											}),
									),
								)),
							],
						}),
						new Paragraph({ children: [] }),
					);
					break;
				}
				case "hr":
					out.push(
						new Paragraph({
							children: [],
							border: {
								bottom: {
									style: BorderStyle.SINGLE,
									size: 6,
									color: "CBD5E1",
									space: 4,
								},
							},
						}),
					);
					break;
				default:
					break;
			}
		}
		return out;
	};

	const body = await blocks(tokens);
	const firstHeading = tokens.find((token) => token.type === "heading") as
		| Tokens.Heading
		| undefined;
	const startsWithTitle =
		firstHeading?.depth === 1 && firstHeading.text.trim() === spec.title.trim();

	const document = new Document({
		title: spec.title,
		creator: "Cap",
		styles: {
			default: {
				document: { run: { font: FONT, size: 22 } },
				heading1: {
					run: { font: FONT, size: 32, bold: true, color: "0F172A" },
				},
				heading2: {
					run: { font: FONT, size: 28, bold: true, color: "1E293B" },
				},
				heading3: {
					run: { font: FONT, size: 24, bold: true, color: "1E293B" },
				},
				title: { run: { font: FONT, size: 44, bold: true, color: "0F172A" } },
			},
		},
		numbering: {
			config: [
				{
					reference: "ordered",
					levels: [0, 1, 2].map((level) => ({
						level,
						format: LevelFormat.DECIMAL,
						text: `%${level + 1}.`,
						alignment: AlignmentType.START,
						style: {
							paragraph: { indent: { left: 720 * (level + 1), hanging: 360 } },
						},
					})),
				},
			],
		},
		sections: [
			{
				children: [
					...(startsWithTitle
						? []
						: [
								new Paragraph({
									heading: HeadingLevel.TITLE,
									children: [new TextRun(spec.title)],
								}),
							]),
					...body,
				],
			},
		],
	});
	return new Uint8Array(await Packer.toBuffer(document));
}
