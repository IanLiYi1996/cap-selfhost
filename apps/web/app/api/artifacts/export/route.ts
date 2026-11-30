import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import { serverEnv } from "@cap/env";
import type { NextRequest } from "next/server";
import { noImages } from "@/lib/artifacts/images";
import { renderDocument } from "@/lib/artifacts/render";
import { artifactFileName } from "@/lib/artifacts/spec";
import { artifactBucket, saveArtifact } from "@/lib/artifacts/store";

export const dynamic = "force-dynamic";

const MAX_MARKDOWN = 200_000;

/** One answer as a Markdown or Word file, without asking the model again. */
export async function POST(request: NextRequest) {
	const user = isCrossSiteCookieWrite(request) ? null : await getCurrentUser();
	if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
	const body = (await request.json().catch(() => null)) as {
		title?: unknown;
		markdown?: unknown;
		format?: unknown;
		videoId?: unknown;
	} | null;
	const markdown = typeof body?.markdown === "string" ? body.markdown : "";
	const format = body?.format === "docx" ? "docx" : "markdown";
	if (!markdown.trim() || markdown.length > MAX_MARKDOWN) {
		return Response.json({ error: "Nothing to export." }, { status: 400 });
	}
	const title =
		(typeof body?.title === "string" && body.title.trim().slice(0, 200)) ||
		"Answer";
	const videoId =
		typeof body?.videoId === "string" &&
		/^[A-Za-z0-9_-]{1,64}$/.test(body.videoId)
			? body.videoId
			: undefined;

	const spec = { format, title, markdown } as const;
	const rendered = await renderDocument(spec, noImages, {
		baseUrl: serverEnv().WEB_URL,
		videoId,
	});
	const meta = await saveArtifact({
		bucket: await artifactBucket(user.id),
		userId: user.id,
		title,
		kind: format,
		fileName: artifactFileName(title, format),
		contentType: rendered.contentType,
		data: rendered.data,
		parts: null,
		context: { kind: "export", videoId: videoId ?? null },
	});
	return Response.json({
		id: meta.id,
		download: `/api/artifacts/${meta.id}/download`,
	});
}
