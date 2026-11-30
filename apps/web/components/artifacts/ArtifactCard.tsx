"use client";

import { useQuery } from "@tanstack/react-query";
import { useState } from "react";

type ArtifactInfo = {
	id: string;
	title: string;
	kind: "markdown" | "docx" | "pptx" | "xlsx" | "file";
	fileName: string;
	size: number;
	parts: number | null;
	revision: number;
	preview: {
		status: "none" | "pending" | "ready" | "failed";
		pages: number;
		urls: string[];
	};
};

const KIND: Record<
	ArtifactInfo["kind"],
	{ label: string; color: string; unit: string }
> = {
	pptx: { label: "PPT", color: "bg-orange-500", unit: "slides" },
	docx: { label: "DOC", color: "bg-blue-600", unit: "pages" },
	xlsx: { label: "XLS", color: "bg-green-600", unit: "sheets" },
	markdown: { label: "MD", color: "bg-gray-600", unit: "" },
	file: { label: "FILE", color: "bg-gray-500", unit: "" },
};

const formatSize = (bytes: number) =>
	bytes >= 1024 * 1024
		? `${(bytes / 1024 / 1024).toFixed(1)} MB`
		: `${Math.max(1, Math.round(bytes / 1024))} KB`;

export const ARTIFACT_LINK = /^cap:\/\/artifact\/([0-9a-f-]{36})$/;

/** A generated file in an answer: what it is, a download, and page previews
 * once they are rendered. Built from spans so it can sit inside a paragraph. */
export function ArtifactCard({ id, label }: { id: string; label?: string }) {
	const [open, setOpen] = useState(false);
	const { data, isError } = useQuery({
		queryKey: ["artifact", id],
		queryFn: async (): Promise<ArtifactInfo> => {
			const response = await fetch(`/api/artifacts/${id}`);
			if (!response.ok) throw new Error("File not found");
			return response.json();
		},
		refetchInterval: (query) =>
			query.state.data?.preview.status === "pending" ? 5_000 : false,
		staleTime: 60_000,
	});

	if (isError) {
		return (
			<span className="text-sm text-gray-10">
				[{label ?? "file"} is not available]
			</span>
		);
	}

	const kind = KIND[data?.kind ?? "file"];
	const count =
		data?.parts ??
		(data?.preview.status === "ready" ? data.preview.pages : null);

	return (
		<span className="block my-2 not-prose">
			<span className="flex gap-3 items-center p-3 rounded-xl border border-gray-5 bg-gray-1">
				<span
					className={`flex flex-none justify-center items-center w-10 h-10 text-[10px] font-bold text-white rounded-lg ${kind.color}`}
				>
					{kind.label}
				</span>
				<span className="flex-1 min-w-0">
					<span className="block text-sm font-medium truncate text-gray-12">
						{data?.fileName ?? label ?? "Loading…"}
					</span>
					<span className="block text-xs text-gray-10">
						{data
							? [
									formatSize(data.size),
									count && kind.unit ? `${count} ${kind.unit}` : null,
									data.revision > 1 ? `v${data.revision}` : null,
									data.preview.status === "pending"
										? "preparing preview…"
										: null,
								]
									.filter(Boolean)
									.join(" · ")
							: ""}
					</span>
				</span>
				{data?.preview.status === "ready" && data.preview.urls.length > 0 && (
					<button
						type="button"
						onClick={() => setOpen((value) => !value)}
						className="flex-none px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-5 text-gray-12 hover:bg-gray-2"
					>
						{open ? "Hide" : "Preview"}
					</button>
				)}
				<a
					href={`/api/artifacts/${id}/download`}
					className="flex-none px-3 py-1.5 text-xs font-medium text-white no-underline rounded-lg bg-gray-12 hover:opacity-90"
				>
					Download
				</a>
			</span>
			{open && data && (
				<span className="flex overflow-x-auto gap-2 pt-2 pb-1">
					{data.preview.urls.map((url, index) => (
						<a
							key={url}
							href={url}
							target="_blank"
							rel="noreferrer"
							className="flex-none"
						>
							<img
								src={url}
								alt={`${data.fileName} page ${index + 1}`}
								loading="lazy"
								className="h-36 rounded-md border border-gray-5"
							/>
						</a>
					))}
				</span>
			)}
		</span>
	);
}

/** "Markdown" and "Word" buttons under an answer. */
export function ExportAnswer({
	markdown,
	title,
	videoId,
}: {
	markdown: string;
	title: string;
	videoId?: string;
}) {
	const [busy, setBusy] = useState<null | "markdown" | "docx">(null);
	const [failed, setFailed] = useState(false);
	const exportAs = async (format: "markdown" | "docx") => {
		setBusy(format);
		setFailed(false);
		try {
			const response = await fetch("/api/artifacts/export", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ markdown, title, format, videoId }),
			});
			const body = (await response.json().catch(() => null)) as {
				download?: string;
			} | null;
			if (!response.ok || !body?.download) throw new Error("export failed");
			window.location.assign(body.download);
		} catch {
			setFailed(true);
		} finally {
			setBusy(null);
		}
	};
	return (
		<span className="flex gap-3 items-center mt-1 text-xs text-gray-10">
			<span>Export</span>
			{(["markdown", "docx"] as const).map((format) => (
				<button
					key={format}
					type="button"
					disabled={busy !== null}
					onClick={() => exportAs(format)}
					className="font-medium text-gray-11 hover:text-gray-12 disabled:opacity-50"
				>
					{busy === format ? "…" : format === "markdown" ? "Markdown" : "Word"}
				</button>
			))}
			{failed && <span className="text-red-500">Export failed</span>}
		</span>
	);
}

/** The text of a streamed answer without the keepalive characters. */
export const visibleAnswer = (text: string) => text.replaceAll("\u200b", "");
