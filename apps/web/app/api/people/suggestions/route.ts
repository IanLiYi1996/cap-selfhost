import { getCurrentUser } from "@cap/database/auth/session";
import { quietly, reply, signIn, writer } from "@/lib/speakers/people-api";
import {
	dismissSuggestion,
	pendingSuggestions,
	searchProgress,
} from "@/lib/speakers/store";

export const dynamic = "force-dynamic";

export async function GET() {
	const user = await getCurrentUser();
	if (!user) return signIn();
	return quietly("listing suggestions", async () => {
		const [suggestions, running] = await Promise.all([
			pendingSuggestions(user.id),
			searchProgress(user.id),
		]);
		return reply({ suggestions, running });
	});
}

/** Refuses one, so that it is not suggested again. */
export async function POST(request: Request) {
	const user = await writer(request);
	if (!user) return signIn();
	const body = (await request.json().catch(() => null)) as {
		videoId?: unknown;
		label?: unknown;
		name?: unknown;
	} | null;
	const { videoId, label, name } = body ?? {};
	if (
		typeof videoId !== "string" ||
		typeof label !== "string" ||
		typeof name !== "string"
	) {
		return reply({ error: "Say which suggestion." }, 422);
	}
	return quietly("refusing a suggestion", async () =>
		(await dismissSuggestion(user.id, videoId, label, name))
			? reply({ ok: true })
			: reply({ error: "Suggestion not found." }, 404),
	);
}
