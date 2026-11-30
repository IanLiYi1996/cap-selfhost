/**
 * Whether an OIDC sign-in's email can be trusted for account linking.
 *
 * A brokering issuer such as Cognito does not mark the email of a user who
 * came in through a federated identity provider as verified. When the app
 * sends sign-in straight to one upstream provider (OIDC_IDENTITY_PROVIDER),
 * an email asserted by that provider is trusted like a verified one: the
 * broker records it in the token's `identities` claim.
 */
export function isTrustedOidcEmail(
	claims: { email?: unknown; email_verified?: unknown; identities?: unknown },
	trustedProvider: string | undefined,
): boolean {
	if (typeof claims.email !== "string" || !claims.email.trim()) return false;
	if (claims.email_verified === true || claims.email_verified === "true") {
		return true;
	}
	if (!trustedProvider) return false;
	let identities: unknown = claims.identities;
	if (typeof identities === "string") {
		try {
			identities = JSON.parse(identities);
		} catch {
			return false;
		}
	}
	return (
		Array.isArray(identities) &&
		identities.some(
			(identity) =>
				identity &&
				typeof identity === "object" &&
				(identity as { providerName?: unknown }).providerName ===
					trustedProvider,
		)
	);
}
