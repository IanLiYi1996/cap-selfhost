import { getCurrentUser } from "@cap/database/auth/session";
import { artifactBucket, loadArtifactMeta } from "@/lib/artifacts/store";
import { runPromise } from "@/lib/server";

export const dynamic = "force-dynamic";

/** Always as an attachment: a generated file must download, not render. */
export async function GET(
	_request: Request,
	props: RouteContext<"/api/artifacts/[artifactId]/download">,
) {
	const user = await getCurrentUser();
	if (!user) return Response.json({ error: "Sign in first." }, { status: 401 });
	const { artifactId } = await props.params;
	const bucket = await artifactBucket(user.id);
	const meta = await loadArtifactMeta(bucket, user.id, artifactId);
	if (!meta)
		return Response.json({ error: "File not found." }, { status: 404 });
	const url = await bucket
		.getSignedDownloadUrl(meta.fileKey, meta.fileName)
		.pipe(runPromise);
	return new Response(null, {
		status: 302,
		headers: { Location: url, "Cache-Control": "no-store" },
	});
}
