import { db } from "@cap/database";
import { isBlockedAccountEmail } from "@cap/database/auth/domain-utils";
import { authApiKeys, users } from "@cap/database/schema";
import { serverEnv } from "@cap/env";
import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { encode } from "next-auth/jwt";
import { getSafeNextPath } from "@/app/(org)/safe-next";

export const dynamic = "force-dynamic";

const MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/**
 * Signs the iOS app's web view in as the app's user, so the web-only pages
 * (Ask, Materials, knowledge search, organization settings) open without a
 * second sign-in. The app's mobile API key arrives in the Authorization
 * header, which a cross-site link or form cannot send, so nobody else can
 * sign a browser into their account through this. The session carries no
 * sign-in time, so actions that need a fresh sign-in still ask for one.
 */
export async function GET(request: Request) {
	const webUrl = serverEnv().WEB_URL;
	const next = getSafeNextPath(
		new URL(request.url).searchParams.get("next"),
		webUrl,
	);
	const [scheme, apiKey] = (request.headers.get("authorization") ?? "").split(
		" ",
	);

	const [row] =
		scheme?.toLowerCase() === "bearer" && apiKey?.length === 36
			? await db()
					.select({
						id: users.id,
						name: users.name,
						lastName: users.lastName,
						email: users.email,
						image: users.image,
						authSessionVersion: users.authSessionVersion,
					})
					.from(authApiKeys)
					.innerJoin(users, eq(users.id, authApiKeys.userId))
					.where(
						and(eq(authApiKeys.id, apiKey), eq(authApiKeys.source, "mobile")),
					)
					.limit(1)
			: [];

	if (!row || isBlockedAccountEmail(row.email)) {
		const login = new URL("/login", webUrl);
		login.searchParams.set("next", next);
		return NextResponse.redirect(login, 303);
	}

	const token = await encode({
		token: {
			id: row.id,
			name: row.name,
			lastName: row.lastName,
			email: row.email,
			picture: row.image,
			sessionVersion: row.authSessionVersion,
			authMethod: "mobile",
		},
		secret: serverEnv().NEXTAUTH_SECRET,
		maxAge: MAX_AGE_SECONDS,
	});

	const response = NextResponse.redirect(new URL(next, webUrl), 303);
	response.cookies.set("next-auth.session-token", token, {
		httpOnly: true,
		sameSite: "none",
		secure: true,
		path: "/",
		maxAge: MAX_AGE_SECONDS,
	});
	response.headers.set("Cache-Control", "private, no-store");
	return response;
}
