import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import { queueKnowledgeIndex } from "@/lib/knowledge/queue";
import { parseSpeakerName } from "@/lib/speakers/labels";
import {
	deletePerson,
	mergePeople,
	removeAlias,
	renamePerson,
} from "@/lib/speakers/store";
import { forgetVoice } from "@/lib/speakers/voice-store";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ personId: string }> };

const writer = (request: Request) =>
	isCrossSiteCookieWrite(request) ? null : getCurrentUser();
const signIn = () =>
	Response.json({ error: "Sign in first." }, { status: 401 });

/** Transcripts show the change at once; search has to be told. */
async function changed(videoIds: string[] | null) {
	if (!videoIds) {
		return Response.json({ error: "Person not found." }, { status: 404 });
	}
	for (const videoId of videoIds) await queueKnowledgeIndex(videoId);
	return Response.json({ ok: true });
}

export async function PATCH(request: Request, props: Props) {
	const user = await writer(request);
	if (!user) return signIn();
	const { personId } = await props.params;
	const body = (await request.json().catch(() => null)) as {
		name?: unknown;
		mergeInto?: unknown;
		removeAlias?: unknown;
		forgetVoice?: unknown;
	} | null;
	if (typeof body?.mergeInto === "string") {
		return changed(await mergePeople(user.id, personId, body.mergeInto));
	}
	if (typeof body?.removeAlias === "string") {
		return changed(await removeAlias(user.id, personId, body.removeAlias));
	}
	if (body?.forgetVoice === true) {
		return changed(await forgetVoice(user.id, personId));
	}
	const name = parseSpeakerName(body?.name);
	if (!name) {
		return Response.json({ error: "Enter a valid name." }, { status: 422 });
	}
	return changed(await renamePerson(user.id, personId, name));
}

export async function DELETE(request: Request, props: Props) {
	const user = await writer(request);
	if (!user) return signIn();
	const { personId } = await props.params;
	return changed(await deletePerson(user.id, personId));
}
