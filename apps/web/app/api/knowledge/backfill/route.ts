import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import type { NextRequest } from "next/server";
import { start } from "workflow/api";
import { knowledgeSession } from "@/lib/knowledge/session";
import { canManageOrganization } from "@/lib/organization-admin";
import { knowledgeBackfillWorkflow } from "@/workflows/knowledge-backfill";

export const dynamic = "force-dynamic";

export async function GET() {
	const session = await knowledgeSession(await getCurrentUser());
	if (!session.ok) return session.response;
	return Response.json({
		canBackfill: await canManageOrganization(session.user.id, session.orgId),
	});
}

/** Index the organization's existing meetings; for owners and admins. */
export async function POST(request: NextRequest) {
	const session = await knowledgeSession(
		isCrossSiteCookieWrite(request) ? null : await getCurrentUser(),
	);
	if (!session.ok) return session.response;
	if (!(await canManageOrganization(session.user.id, session.orgId))) {
		return Response.json(
			{ error: "Only organization owners and admins can do this." },
			{ status: 403 },
		);
	}
	await start(knowledgeBackfillWorkflow, [{ orgId: session.orgId }]);
	return Response.json({ started: true }, { status: 202 });
}
