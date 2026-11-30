import type { ArtifactFormat } from "./spec";

export type ArtifactKind = ArtifactFormat | "file";

const base = (userId: string, id: string) => `artifacts/${userId}/${id}`;

/** Keeps the extension: the preview task picks its converter by it. */
export const artifactFileKey = (userId: string, id: string, fileName: string) =>
	`${base(userId, id)}/file.${fileName.split(".").pop()?.toLowerCase() || "bin"}`;

export function artifactKindFor(fileName: string): {
	kind: ArtifactKind;
	contentType: string;
} {
	const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
	const known: Record<string, { kind: ArtifactKind; contentType: string }> = {
		md: { kind: "markdown", contentType: "text/markdown; charset=utf-8" },
		docx: {
			kind: "docx",
			contentType:
				"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
		},
		pptx: {
			kind: "pptx",
			contentType:
				"application/vnd.openxmlformats-officedocument.presentationml.presentation",
		},
		xlsx: {
			kind: "xlsx",
			contentType:
				"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
		},
		csv: { kind: "file", contentType: "text/csv; charset=utf-8" },
		pdf: { kind: "file", contentType: "application/pdf" },
		png: { kind: "file", contentType: "image/png" },
		jpg: { kind: "file", contentType: "image/jpeg" },
		json: { kind: "file", contentType: "application/json" },
		txt: { kind: "file", contentType: "text/plain; charset=utf-8" },
	};
	return (
		known[extension] ?? {
			kind: "file",
			contentType: "application/octet-stream",
		}
	);
}
