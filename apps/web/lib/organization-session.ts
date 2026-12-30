import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import type { Organisation } from "@cap/web-domain";
import { organizationRole } from "@/lib/organization-admin";

/**
 * The signed-in user in their active organization. Pass the request for a
 * write, so one sent from another site counts as signed out.
 */
export async function organizationSession(write?: Request) {
	const user =
		write && isCrossSiteCookieWrite(write) ? null : await getCurrentUser();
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
