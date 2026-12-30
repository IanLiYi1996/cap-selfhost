import { getCurrentUser } from "@cap/database/auth/session";
import { quietly, reply, signIn, writer } from "@/lib/speakers/people-api";
import { listVoices, removeVoice } from "@/lib/speakers/voice-store";

export const dynamic = "force-dynamic";

type Props = { params: Promise<{ personId: string }> };

export async function GET(_request: Request, props: Props) {
	const user = await getCurrentUser();
	if (!user) return signIn();
	const { personId } = await props.params;
	return quietly("listing voices", async () => {
		const voices = await listVoices(user.id, personId);
		return voices
			? reply({ voices })
			: reply({ error: "Person not found." }, 404);
	});
}

export async function DELETE(request: Request, props: Props) {
	const user = await writer(request);
	if (!user) return signIn();
	const body = (await request.json().catch(() => null)) as {
		uploadId?: unknown;
		videoId?: unknown;
		label?: unknown;
	} | null;
	const { uploadId, videoId, label } = body ?? {};
	const voice =
		typeof uploadId === "string"
			? { uploadId }
			: typeof videoId === "string" && typeof label === "string"
				? { videoId, label }
				: null;
	if (!voice) return reply({ error: "Say which voice." }, 422);
	const { personId } = await props.params;
	return quietly("removing a voice", async () =>
		(await removeVoice(user.id, personId, voice))
			? reply({ ok: true })
			: reply({ error: "Voice not found." }, 404),
	);
}
