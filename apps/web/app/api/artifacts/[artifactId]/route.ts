import { getCurrentUser } from "@cap/database/auth/session";
import {
	artifactBucket,
	artifactPreviewIndexKey,
	loadArtifactMeta,
} from "@/lib/artifacts/store";
import { runPromise } from "@/lib/server";
import { parsePagesIndex } from "@/lib/video-materials/pages";
import { readText } from "@/lib/video-materials/storage";

export const dynamic = "force-dynamic";

const PREVIEW_PAGES = 12;

/** A file's details and preview page images, for its card in the chat. */
export async function GET(
	_request: Request,
	props: RouteContext<"/api/artifacts/[artifactId]">,
) {
	const user = await getCurrentUser();
	if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
	const { artifactId } = await props.params;
	const bucket = await artifactBucket(user.id);
	const meta = await loadArtifactMeta(bucket, user.id, artifactId);
	if (!meta)
		return Response.json({ error: "File not found." }, { status: 404 });

	let previews: string[] = [];
	if (meta.preview.status === "ready") {
		const index = parsePagesIndex(
			await readText(bucket, artifactPreviewIndexKey(user.id, artifactId)),
		);
		previews = await Promise.all(
			(index?.pages ?? [])
				.slice(0, PREVIEW_PAGES)
				.map((page) => bucket.getSignedObjectUrl(page.key).pipe(runPromise)),
		);
	}
	return Response.json(
		{
			id: meta.id,
			title: meta.title,
			kind: meta.kind,
			fileName: meta.fileName,
			size: meta.size,
			parts: meta.parts,
			revision: meta.revision,
			createdAt: meta.createdAt,
			preview: {
				status: meta.preview.status,
				pages: meta.preview.pages,
				urls: previews,
			},
		},
		{ headers: { "Cache-Control": "no-store" } },
	);
}
