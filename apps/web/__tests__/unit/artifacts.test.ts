import { deflateSync } from "node:zlib";
import JSZip from "jszip";
import { describe, expect, it } from "vitest";
import {
	fitInside,
	type ImageSource,
	imageSize,
	noImages,
	toResolvedImage,
} from "@/lib/artifacts/images";
import { artifactFileKey, artifactKindFor } from "@/lib/artifacts/keys";
import { absoluteLinks, plainText } from "@/lib/artifacts/links";
import { renderDocument } from "@/lib/artifacts/render";
import {
	artifactFileName,
	checkSpec,
	type DocumentSpec,
	documentSpecSchema,
} from "@/lib/artifacts/spec";
import { nearestFrame, parseRecordingImageRef } from "@/lib/video-qa/images";

const links = { baseUrl: "https://cap.example.com/", videoId: "v1" };

function crc32(bytes: Uint8Array) {
	let crc = 0xffffffff;
	for (const byte of bytes) {
		crc ^= byte;
		for (let k = 0; k < 8; k++)
			crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
	}
	return (crc ^ 0xffffffff) >>> 0;
}

/** A real RGB PNG of the given size. */
function makePng(width: number, height: number): Uint8Array {
	const chunk = (type: string, data: Uint8Array) => {
		const body = new Uint8Array([...new TextEncoder().encode(type), ...data]);
		const out = new Uint8Array(12 + data.length);
		const view = new DataView(out.buffer);
		view.setUint32(0, data.length);
		out.set(body, 4);
		view.setUint32(8 + data.length, crc32(body));
		return out;
	};
	const header = new Uint8Array(13);
	const hv = new DataView(header.buffer);
	hv.setUint32(0, width);
	hv.setUint32(4, height);
	header.set([8, 2, 0, 0, 0], 8);
	const raw = new Uint8Array(height * (1 + width * 3)).fill(200);
	for (let y = 0; y < height; y++) raw[y * (1 + width * 3)] = 0;
	return new Uint8Array([
		0x89,
		0x50,
		0x4e,
		0x47,
		0x0d,
		0x0a,
		0x1a,
		0x0a,
		...chunk("IHDR", header),
		...chunk("IDAT", new Uint8Array(deflateSync(raw))),
		...chunk("IEND", new Uint8Array()),
	]);
}

const PNG = makePng(4, 2);

describe("spec", () => {
	it("names files safely, keeping Chinese", () => {
		expect(artifactFileName('评审/纪要: "v2"', "pptx")).toBe(
			"评审 纪要 v2.pptx",
		);
		expect(artifactFileName("..", "docx")).toBe("document.docx");
		expect(artifactFileName("a\u0007b", "markdown")).toBe("a b.md");
	});

	it("checks that each format has its content", () => {
		const base = { title: "t" };
		expect(checkSpec({ ...base, format: "docx" })).toMatchObject({ ok: false });
		expect(checkSpec({ ...base, format: "pptx", slides: [] })).toMatchObject({
			ok: false,
		});
		expect(
			checkSpec({
				...base,
				format: "pptx",
				slides: [
					{
						layout: "chart",
						title: "c",
						chart: {
							type: "bar",
							categories: ["a", "b"],
							series: [{ name: "s", values: [1] }],
						},
					},
				],
			}),
		).toMatchObject({
			ok: false,
			error: expect.stringContaining("1 values for 2 categories"),
		});
		expect(
			checkSpec({ ...base, format: "markdown", markdown: "# hi" }),
		).toEqual({ ok: true });
	});

	it("rejects specs the schema does not allow", () => {
		expect(
			documentSpecSchema.safeParse({ format: "pdf", title: "t" }).success,
		).toBe(false);
	});
});

describe("links", () => {
	it("turns citations into links to the share page", () => {
		const text = absoluteLinks(
			"决议 [05:12]，详见 [周会 12:30](cap://video/v2?t=750) 和 [12:00](https://x.test)",
			links,
		);
		expect(text).toBe(
			"决议 [05:12](https://cap.example.com/s/v1?t=312)，详见 [周会 12:30](https://cap.example.com/s/v2?t=750) 和 [12:00](https://x.test)",
		);
		expect(absoluteLinks("[bad](cap://video/../x)", links)).toBe("bad");
	});

	it("leaves bare times alone outside one recording", () => {
		expect(absoluteLinks("at [05:12]", { baseUrl: "https://c" })).toBe(
			"at [05:12]",
		);
	});

	it("gives slides plain text and collects the link targets", () => {
		expect(
			plainText("**默认**体验优先 [05:12]，见 [方案](https://x.test/a)", links),
		).toEqual({
			text: "默认体验优先 [05:12]，见 方案",
			sources: [
				"05:12: https://cap.example.com/s/v1?t=312",
				"方案: https://x.test/a",
			],
		});
	});
});

describe("images", () => {
	it("reads PNG sizes and fits boxes", () => {
		expect(imageSize(PNG)).toEqual({
			width: 4,
			height: 2,
			mediaType: "image/png",
		});
		expect(fitInside({ width: 4, height: 2 }, 10, 10)).toEqual({ w: 10, h: 5 });
		expect(toResolvedImage(new Uint8Array([1, 2, 3]))).toBeNull();
	});

	it("parses recording image refs and finds the nearest frame", () => {
		expect(parseRecordingImageRef("frame@75.5")).toEqual({
			kind: "frame",
			seconds: 75.5,
		});
		expect(parseRecordingImageRef("material:规则.pdf#3")).toEqual({
			kind: "material",
			material: "规则.pdf",
			page: 3,
		});
		expect(parseRecordingImageRef("S1R3")).toBeNull();
		const frames = {
			version: 1 as const,
			durationSeconds: 100,
			frames: [
				{ t: 10, key: "a", keyframe: true },
				{ t: 70, key: "b", keyframe: false },
				{ t: 90, key: "c", keyframe: true },
			],
		};
		expect(nearestFrame(frames, 76)?.key).toBe("b");
		expect(nearestFrame(null, 5)).toBeNull();
	});
});

describe("store", () => {
	it("keeps the extension in the file key and infers kinds", () => {
		expect(artifactFileKey("u", "id", "评审.pptx")).toBe(
			"artifacts/u/id/file.pptx",
		);
		expect(artifactKindFor("chart.xlsx").kind).toBe("xlsx");
		expect(artifactKindFor("report.pdf")).toEqual({
			kind: "file",
			contentType: "application/pdf",
		});
	});
});

describe("renderDocument", () => {
	const images: ImageSource = {
		load: async (ref) => (ref === "frame@10" ? toResolvedImage(PNG) : null),
		href: (ref) =>
			ref === "frame@10" ? "https://cap.example.com/s/v1?t=10" : null,
	};

	it("builds a deck with one slide per spec slide, splitting long tables, with notes", async () => {
		const spec: DocumentSpec = {
			format: "pptx",
			title: "评审",
			slides: [
				{ layout: "title", title: "评审", subtitle: "11-20" },
				{
					layout: "bullets",
					title: "决议",
					bullets: ["体验优先 [05:12]"],
					notes: "见会议",
				},
				{ layout: "image", title: "界面", image: { ref: "frame@10" } },
				{
					layout: "table",
					title: "行动项",
					table: {
						headers: ["事项"],
						rows: Array.from({ length: 12 }, (_, i) => [`第${i}项`]),
					},
				},
			],
		};
		const out = await renderDocument(spec, images, links);
		expect(out.parts).toBe(4);
		const zip = await JSZip.loadAsync(out.data);
		const slides = Object.keys(zip.files).filter((name) =>
			/^ppt\/slides\/slide\d+\.xml$/.test(name),
		);
		expect(slides).toHaveLength(5);
		const notes = await Promise.all(
			Object.keys(zip.files)
				.filter((name) => /^ppt\/notesSlides\/notesSlide\d+\.xml$/.test(name))
				.map((name) => zip.file(name)?.async("string")),
		);
		expect(notes.join("")).toContain("https://cap.example.com/s/v1?t=312");
		expect(
			Object.keys(zip.files).some((name) => name.startsWith("ppt/media/")),
		).toBe(true);
	});

	it("builds a Word document with headings, tables, links and images", async () => {
		const out = await renderDocument(
			{
				format: "docx",
				title: "纪要",
				markdown:
					"## 结论\n\n- 体验优先 [05:12]\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n![界面](frame@10)",
			},
			images,
			links,
		);
		const zip = await JSZip.loadAsync(out.data);
		const xml = (await zip.file("word/document.xml")?.async("string")) ?? "";
		expect(xml).toContain("结论");
		expect(xml).toContain("<w:tbl>");
		const rels =
			(await zip.file("word/_rels/document.xml.rels")?.async("string")) ?? "";
		expect(rels).toContain("https://cap.example.com/s/v1?t=312");
		expect(
			Object.keys(zip.files).some((name) => name.startsWith("word/media/")),
		).toBe(true);
	});

	it("builds a workbook with one sheet per spec sheet", async () => {
		const out = await renderDocument(
			{
				format: "xlsx",
				title: "行动项",
				sheets: [
					{ name: "行动项", headers: ["事项", "数量"], rows: [["看板", 3]] },
					{ name: "行动项", headers: ["x"], rows: [] },
				],
			},
			noImages,
			links,
		);
		const zip = await JSZip.loadAsync(out.data);
		const workbook = (await zip.file("xl/workbook.xml")?.async("string")) ?? "";
		expect(workbook).toContain('name="行动项"');
		expect(workbook).toContain('name="行动项 2"');
	});

	it("writes Markdown with absolute links and images as links", async () => {
		const out = await renderDocument(
			{
				format: "markdown",
				title: "纪要",
				markdown: "见 [05:12]\n\n![界面](frame@10)",
			},
			images,
			links,
		);
		expect(new TextDecoder().decode(out.data)).toBe(
			"# 纪要\n\n见 [05:12](https://cap.example.com/s/v1?t=312)\n\n[界面](https://cap.example.com/s/v1?t=10)\n",
		);
	});
});
