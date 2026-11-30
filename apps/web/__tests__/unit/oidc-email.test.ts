import { isTrustedOidcEmail } from "@cap/database/auth/oidc-email";
import { describe, expect, it } from "vitest";

describe("isTrustedOidcEmail", () => {
	it("trusts an email the issuer marks verified", () => {
		expect(
			isTrustedOidcEmail({ email: "a@x.com", email_verified: true }, undefined),
		).toBe(true);
	});

	it("rejects an unverified email from a plain issuer", () => {
		expect(
			isTrustedOidcEmail(
				{ email: "a@x.com", email_verified: false },
				undefined,
			),
		).toBe(false);
		expect(isTrustedOidcEmail({ email: "a@x.com" }, undefined)).toBe(false);
	});

	it("trusts an email Cognito got from the configured federated provider", () => {
		const identities = [
			{ providerName: "CompanySSO", providerType: "OIDC", userId: "jdoe" },
		];
		expect(
			isTrustedOidcEmail(
				{ email: "a@amazon.com", email_verified: false, identities },
				"CompanySSO",
			),
		).toBe(true);
		expect(
			isTrustedOidcEmail(
				{ email: "a@amazon.com", identities: JSON.stringify(identities) },
				"CompanySSO",
			),
		).toBe(true);
	});

	it("does not trust another provider, a missing email or a broken claim", () => {
		const identities = [{ providerName: "Google" }];
		expect(
			isTrustedOidcEmail({ email: "a@x.com", identities }, "CompanySSO"),
		).toBe(false);
		expect(
			isTrustedOidcEmail(
				{ identities: [{ providerName: "CompanySSO" }] },
				"CompanySSO",
			),
		).toBe(false);
		expect(
			isTrustedOidcEmail({ email: "a@x.com", identities: "{" }, "CompanySSO"),
		).toBe(false);
	});
});
