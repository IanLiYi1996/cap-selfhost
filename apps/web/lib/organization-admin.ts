import { db } from "@cap/database";
import { organizationMembers, organizations } from "@cap/database/schema";
import type { Organisation, User } from "@cap/web-domain";
import { and, eq } from "drizzle-orm";

export async function organizationRole(
	userId: User.UserId,
	orgId: Organisation.OrganisationId,
): Promise<"owner" | "admin" | "member" | null> {
	const [org] = await db()
		.select({ ownerId: organizations.ownerId })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
	if (!org) return null;
	if (org.ownerId === userId) return "owner";
	const [member] = await db()
		.select({ role: organizationMembers.role })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, orgId),
				eq(organizationMembers.userId, userId),
			),
		)
		.limit(1);
	if (!member) return null;
	return member.role === "owner" || member.role === "admin"
		? member.role
		: "member";
}

export async function canManageOrganization(
	userId: User.UserId,
	orgId: Organisation.OrganisationId,
) {
	const role = await organizationRole(userId, orgId);
	return role === "owner" || role === "admin";
}
