import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";

export const reply = (body: unknown, status = 200) =>
	Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

export const signIn = () => reply({ error: "Sign in first." }, 401);

/** The user, unless another site sent this request with their cookie. */
export const writer = async (request: Request) =>
	isCrossSiteCookieWrite(request) ? null : getCurrentUser();

/**
 * Database errors quote their parameters, which are names here, and what a
 * route throws is reported with its message.
 */
export async function quietly(
	what: string,
	run: () => Promise<Response>,
): Promise<Response> {
	try {
		return await run();
	} catch (error) {
		console.error(
			`[speakers] ${what} failed`,
			error instanceof Error ? error.name : "",
		);
		return reply({ error: "Something went wrong. Try again." }, 500);
	}
}
