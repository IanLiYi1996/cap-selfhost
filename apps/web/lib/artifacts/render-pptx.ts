import PptxGenJS from "pptxgenjs";
import { fitInside, type ImageSource, type ResolvedImage } from "./images";
import { type LinkContext, plainText } from "./links";
import type { DocumentSpec, SlideSpec } from "./spec";

/** 16:9, in inches. */
const W = 13.333;
const H = 7.5;
const MARGIN = 0.6;
const CONTENT_TOP = 1.45;
const CONTENT_H = H - CONTENT_TOP - 0.75;

const THEME = {
	font: "Microsoft YaHei",
	dark: "0F172A",
	accent: "2563EB",
	text: "1E293B",
	muted: "64748B",
	light: "F1F5F9",
	chart: [
		"2563EB",
		"F59E0B",
		"10B981",
		"EF4444",
		"8B5CF6",
		"06B6D4",
		"EC4899",
		"84CC16",
	],
};

const TABLE_ROWS_PER_SLIDE = 10;

type Bullet = NonNullable<SlideSpec["bullets"]>[number];

const bulletText = (bullet: Bullet) =>
	typeof bullet === "string" ? { text: bullet, level: 0 } : bullet;

export async function renderPptx(
	spec: DocumentSpec,
	images: ImageSource,
	links: LinkContext,
): Promise<Uint8Array> {
	const pptx = new PptxGenJS();
	pptx.layout = "LAYOUT_WIDE";
	pptx.title = spec.title;
	pptx.author = "Cap";
	pptx.theme = { headFontFace: THEME.font, bodyFontFace: THEME.font };
	pptx.defineSlideMaster({
		title: "CONTENT",
		background: { color: "FFFFFF" },
		objects: [
			{ rect: { x: 0, y: 0, w: W, h: 0.08, fill: { color: THEME.accent } } },
			{
				text: {
					text: spec.title,
					options: {
						x: MARGIN,
						y: H - 0.5,
						w: 9,
						h: 0.3,
						fontSize: 10,
						color: THEME.muted,
						fontFace: THEME.font,
					},
				},
			},
		],
		slideNumber: {
			x: W - 1.1,
			y: H - 0.5,
			w: 0.6,
			h: 0.3,
			fontSize: 10,
			color: THEME.muted,
		},
	});

	const plain = (value: string, sources: string[]) => {
		const result = plainText(value, links);
		sources.push(...result.sources);
		return result.text;
	};

	const addNotes = (
		slide: PptxGenJS.Slide,
		notes: string | undefined,
		sources: string[],
	) => {
		const unique = [...new Set(sources)];
		const parts = [
			notes ? plainText(notes, links).text : "",
			unique.length ? `Sources:\n${unique.join("\n")}` : "",
		].filter(Boolean);
		if (parts.length) slide.addNotes(parts.join("\n\n"));
	};

	const addTitle = (
		slide: PptxGenJS.Slide,
		title: string,
		sources: string[],
	) => {
		slide.addText(plain(title, sources), {
			x: MARGIN,
			y: 0.35,
			w: W - MARGIN * 2,
			h: 0.95,
			fontSize: 28,
			bold: true,
			color: THEME.text,
			fontFace: THEME.font,
			valign: "middle",
			fit: "shrink",
		});
	};

	const bulletRuns = (bullets: Bullet[], sources: string[], fontSize: number) =>
		bullets.map((raw) => {
			const bullet = bulletText(raw);
			return {
				text: plain(bullet.text, sources),
				options: {
					bullet: bullet.level === 0 ? true : { indent: 18 },
					indentLevel: bullet.level,
					fontSize: bullet.level === 0 ? fontSize : fontSize - 2,
					color: bullet.level === 0 ? THEME.text : THEME.muted,
					paraSpaceAfter: 6,
					breakLine: true,
				},
			};
		});

	const addBullets = (
		slide: PptxGenJS.Slide,
		bullets: Bullet[],
		box: { x: number; y: number; w: number; h: number },
		sources: string[],
	) => {
		if (bullets.length === 0) return;
		const fontSize = bullets.length <= 5 ? 20 : bullets.length <= 8 ? 17 : 15;
		slide.addText(bulletRuns(bullets, sources, fontSize), {
			...box,
			fontFace: THEME.font,
			valign: "top",
			fit: "shrink",
		});
	};

	const addImage = async (
		slide: PptxGenJS.Slide,
		ref: string,
		caption: string | undefined,
		box: { x: number; y: number; w: number; h: number },
		sources: string[],
	): Promise<boolean> => {
		const image: ResolvedImage | null = await images
			.load(ref)
			.catch(() => null);
		const captionH = caption ? 0.4 : 0;
		if (!image) {
			slide.addText(`[image unavailable: ${ref}]`, {
				...box,
				fontSize: 14,
				color: THEME.muted,
				align: "center",
				fill: { color: THEME.light },
			});
			return false;
		}
		const size = fitInside(image, box.w, box.h - captionH);
		const x = box.x + (box.w - size.w) / 2;
		slide.addImage({
			data: `${image.mediaType};base64,${Buffer.from(image.data).toString("base64")}`,
			x,
			y: box.y,
			w: size.w,
			h: size.h,
		});
		const href = images.href(ref);
		if (href) sources.push(`${caption ?? ref}: ${href}`);
		if (caption) {
			slide.addText(plain(caption, sources), {
				x: box.x,
				y: box.y + size.h + 0.05,
				w: box.w,
				h: 0.35,
				fontSize: 11,
				color: THEME.muted,
				align: "center",
				fontFace: THEME.font,
			});
		}
		return true;
	};

	for (const spec_ of spec.slides ?? []) {
		const sources: string[] = [];
		switch (spec_.layout) {
			case "title":
			case "section": {
				const slide = pptx.addSlide();
				slide.background = {
					color: spec_.layout === "title" ? THEME.dark : THEME.accent,
				};
				slide.addText(plain(spec_.title, sources), {
					x: MARGIN + 0.2,
					y: spec_.layout === "title" ? 2.4 : 2.8,
					w: W - MARGIN * 2 - 0.4,
					h: 1.4,
					fontSize: spec_.layout === "title" ? 40 : 34,
					bold: true,
					color: "FFFFFF",
					fontFace: THEME.font,
					fit: "shrink",
				});
				if (spec_.subtitle) {
					slide.addText(plain(spec_.subtitle, sources), {
						x: MARGIN + 0.2,
						y: spec_.layout === "title" ? 3.9 : 4.2,
						w: W - MARGIN * 2 - 0.4,
						h: 0.8,
						fontSize: 18,
						color: "CBD5E1",
						fontFace: THEME.font,
						fit: "shrink",
					});
				}
				addNotes(slide, spec_.notes, sources);
				break;
			}
			case "two_column": {
				const slide = pptx.addSlide({ masterName: "CONTENT" });
				addTitle(slide, spec_.title, sources);
				const columnW = (W - MARGIN * 2 - 0.5) / 2;
				for (const [index, column] of [spec_.left, spec_.right].entries()) {
					if (!column) continue;
					const x = MARGIN + index * (columnW + 0.5);
					let y = CONTENT_TOP;
					if (column.heading) {
						slide.addText(plain(column.heading, sources), {
							x,
							y,
							w: columnW,
							h: 0.5,
							fontSize: 18,
							bold: true,
							color: THEME.accent,
							fontFace: THEME.font,
						});
						y += 0.6;
					}
					addBullets(
						slide,
						column.bullets,
						{ x, y, w: columnW, h: CONTENT_TOP + CONTENT_H - y },
						sources,
					);
				}
				addNotes(slide, spec_.notes, sources);
				break;
			}
			case "image": {
				const slide = pptx.addSlide({ masterName: "CONTENT" });
				addTitle(slide, spec_.title, sources);
				const withText = Boolean(spec_.bullets?.length);
				const imageW = withText ? 7.8 : W - MARGIN * 2;
				if (spec_.image) {
					await addImage(
						slide,
						spec_.image.ref,
						spec_.image.caption,
						{ x: MARGIN, y: CONTENT_TOP, w: imageW, h: CONTENT_H },
						sources,
					);
				}
				if (withText) {
					addBullets(
						slide,
						spec_.bullets ?? [],
						{
							x: MARGIN + imageW + 0.4,
							y: CONTENT_TOP,
							w: W - MARGIN * 2 - imageW - 0.4,
							h: CONTENT_H,
						},
						sources,
					);
				}
				addNotes(slide, spec_.notes, sources);
				break;
			}
			case "chart": {
				const slide = pptx.addSlide({ masterName: "CONTENT" });
				addTitle(slide, spec_.title, sources);
				const chart = spec_.chart;
				if (chart) {
					const type =
						chart.type === "line"
							? pptx.ChartType.line
							: chart.type === "pie"
								? pptx.ChartType.pie
								: chart.type === "doughnut"
									? pptx.ChartType.doughnut
									: pptx.ChartType.bar;
					const round = chart.type === "pie" || chart.type === "doughnut";
					const withText = Boolean(spec_.bullets?.length);
					const chartW = withText ? 8.2 : W - MARGIN * 2;
					slide.addChart(
						type,
						chart.series.map((series) => ({
							name: plain(series.name, sources),
							labels: chart.categories.map((c) => plain(c, sources)),
							values: series.values,
						})),
						{
							x: MARGIN,
							y: CONTENT_TOP,
							w: chartW,
							h: CONTENT_H,
							barDir: chart.type === "bar" ? "bar" : "col",
							chartColors: THEME.chart,
							showLegend: round || chart.series.length > 1,
							legendPos: "b",
							legendFontFace: THEME.font,
							showValue: !round && chart.categories.length <= 12,
							showPercent: round,
							dataLabelFontFace: THEME.font,
							catAxisLabelFontFace: THEME.font,
							valAxisLabelFontFace: THEME.font,
							valAxisTitle: chart.unit,
							showValAxisTitle: Boolean(chart.unit) && !round,
							catAxisLabelFontSize: 12,
							valAxisLabelFontSize: 11,
							dataLabelFontSize: 11,
						},
					);
					if (withText) {
						addBullets(
							slide,
							spec_.bullets ?? [],
							{
								x: MARGIN + chartW + 0.4,
								y: CONTENT_TOP,
								w: W - MARGIN * 2 - chartW - 0.4,
								h: CONTENT_H,
							},
							sources,
						);
					}
				}
				addNotes(slide, spec_.notes, sources);
				break;
			}
			case "table": {
				const table = spec_.table;
				const rows = table?.rows ?? [];
				const pages = Math.max(
					1,
					Math.ceil(rows.length / TABLE_ROWS_PER_SLIDE),
				);
				for (let page = 0; page < pages; page++) {
					const slide = pptx.addSlide({ masterName: "CONTENT" });
					addTitle(
						slide,
						pages > 1 ? `${spec_.title} (${page + 1}/${pages})` : spec_.title,
						sources,
					);
					if (table) {
						const header = table.headers.map((cell) => ({
							text: plain(cell, sources),
							options: {
								bold: true,
								color: "FFFFFF",
								fill: { color: THEME.accent },
							},
						}));
						const body = rows
							.slice(
								page * TABLE_ROWS_PER_SLIDE,
								(page + 1) * TABLE_ROWS_PER_SLIDE,
							)
							.map((row, index) =>
								table.headers.map((_, column) => ({
									text: plain(row[column] ?? "", sources),
									options: {
										fill: { color: index % 2 ? "FFFFFF" : THEME.light },
									},
								})),
							);
						slide.addTable([header, ...body], {
							x: MARGIN,
							y: CONTENT_TOP,
							w: W - MARGIN * 2,
							colW: table.headers.map(
								() => (W - MARGIN * 2) / table.headers.length,
							),
							fontFace: THEME.font,
							fontSize: table.headers.length > 5 ? 11 : 13,
							color: THEME.text,
							border: { type: "solid", pt: 0.5, color: "CBD5E1" },
							valign: "middle",
							margin: 0.06,
						});
					}
					addNotes(slide, spec_.notes, page === pages - 1 ? sources : []);
				}
				break;
			}
			case "quote": {
				const slide = pptx.addSlide({ masterName: "CONTENT" });
				addTitle(slide, spec_.title, sources);
				const quote = spec_.quote;
				if (quote) {
					slide.addText(`“${plain(quote.text, sources)}”`, {
						x: MARGIN + 0.8,
						y: CONTENT_TOP + 0.4,
						w: W - MARGIN * 2 - 1.6,
						h: 3.2,
						fontSize: 26,
						italic: true,
						color: THEME.text,
						fontFace: THEME.font,
						align: "center",
						valign: "middle",
						fit: "shrink",
					});
					if (quote.source) {
						slide.addText(`— ${plain(quote.source, sources)}`, {
							x: MARGIN + 0.8,
							y: CONTENT_TOP + 3.8,
							w: W - MARGIN * 2 - 1.6,
							h: 0.6,
							fontSize: 16,
							color: THEME.muted,
							fontFace: THEME.font,
							align: "center",
						});
					}
				}
				addNotes(slide, spec_.notes, sources);
				break;
			}
			default: {
				const slide = pptx.addSlide({ masterName: "CONTENT" });
				addTitle(slide, spec_.title, sources);
				addBullets(
					slide,
					spec_.bullets ?? [],
					{ x: MARGIN, y: CONTENT_TOP, w: W - MARGIN * 2, h: CONTENT_H },
					sources,
				);
				addNotes(slide, spec_.notes, sources);
			}
		}
	}

	const output = await pptx.write({ outputType: "nodebuffer" });
	return new Uint8Array(output as Buffer);
}
