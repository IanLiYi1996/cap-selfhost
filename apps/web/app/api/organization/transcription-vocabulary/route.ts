import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import type { Organisation } from "@cap/web-domain";
import { isAwsTranscribeConfigured } from "@/lib/aws-transcribe";
import { organizationRole } from "@/lib/organization-admin";
import {
	loadCorrectionsSource,
	loadVocabularySource,
	saveCorrections,
	saveVocabulary,
	vocabularyStates,
} from "@/lib/transcribe-vocabulary-store";

export const dynamic = "force-dynamic";

const MAX_TEXT_LENGTH = 100_000;

async function vocabularySession(
	user: Awaited<ReturnType<typeof getCurrentUser>>,
) {
	if (!user) {
		return {
			ok: false as const,
			response: Response.json({ error: "Sign in first." }, { status: 401 }),
		};
	}
	const orgId = user.activeOrganizationId as Organisation.OrganisationId | null;
	const role = orgId ? await organizationRole(user.id, orgId) : null;
	if (!orgId || !role) {
		return {
			ok: false as const,
			response: Response.json(
				{ error: "Choose an organization first." },
				{ status: 400 },
			),
		};
	}
	return {
		ok: true as const,
		user,
		orgId,
		canEdit: role === "owner" || role === "admin",
	};
}

export async function GET() {
	if (!isAwsTranscribeConfigured()) return Response.json({ enabled: false });
	const session = await vocabularySession(await getCurrentUser());
	if (!session.ok) return session.response;
	const [source, corrections] = await Promise.all([
		loadVocabularySource(session.orgId),
		loadCorrectionsSource(session.orgId),
	]);
	return Response.json({
		enabled: true,
		canEdit: session.canEdit,
		text: source?.text ?? "",
		updatedAt: source?.updatedAt ?? null,
		corrections: corrections?.text ?? "",
		languages: await vocabularyStates(session.orgId, source),
	});
}

export async function PUT(request: Request) {
	if (!isAwsTranscribeConfigured()) {
		return Response.json(
			{ error: "Amazon Transcribe is not the transcription backend here." },
			{ status: 503 },
		);
	}
	const session = await vocabularySession(
		isCrossSiteCookieWrite(request) ? null : await getCurrentUser(),
	);
	if (!session.ok) return session.response;
	if (!session.canEdit) {
		return Response.json(
			{ error: "Only organization owners and admins can do this." },
			{ status: 403 },
		);
	}
	const body = (await request.json().catch(() => null)) as {
		text?: unknown;
		corrections?: unknown;
	} | null;
	if (
		typeof body?.corrections === "string" &&
		body.corrections.length <= MAX_TEXT_LENGTH
	) {
		const saved = await saveCorrections(
			session.orgId,
			body.corrections,
			session.user.id,
		);
		return saved.ok
			? Response.json({ saved: true })
			: Response.json(
					{ error: "Fix these lines first.", problems: saved.problems },
					{ status: 422 },
				);
	}
	if (typeof body?.text !== "string" || body.text.length > MAX_TEXT_LENGTH) {
		return Response.json({ error: "Send the list as text." }, { status: 400 });
	}
	const result = await saveVocabulary(
		session.orgId,
		body.text,
		session.user.id,
	);
	if (!result.ok) {
		return "busy" in result
			? Response.json(
					{
						error:
							"The last change is still being applied. Try again in a minute.",
					},
					{ status: 409 },
				)
			: Response.json(
					{ error: "Fix these lines first.", problems: result.problems },
					{ status: 422 },
				);
	}
	return Response.json({
		saved: true,
		languages: await vocabularyStates(
			session.orgId,
			await loadVocabularySource(session.orgId),
		),
	});
}
