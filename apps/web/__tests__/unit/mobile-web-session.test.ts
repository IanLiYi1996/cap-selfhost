import { decode } from "next-auth/jwt";
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ rows: [] as unknown[] }));

vi.mock("@cap/database", () => ({
	db: () => ({
		select: () => ({
			from: () => ({
				innerJoin: () => ({
					where: () => ({ limit: async () => state.rows }),
				}),
			}),
		}),
	}),
}));

vi.mock("@cap/database/schema", () => ({
	authApiKeys: { id: "id", userId: "userId", source: "source" },
	users: { id: "id" },
}));

vi.mock("@cap/database/auth/domain-utils", () => ({
	isBlockedAccountEmail: (email: string) => email === "blocked@example.com",
}));

const SECRET = "test-secret-test-secret-test-secret";

vi.mock("@cap/env", () => ({
	serverEnv: () => ({
		WEB_URL: "https://cap.example.com",
		NEXTAUTH_SECRET: SECRET,
	}),
}));

const { GET } = await import("@/app/api/mobile-web/session/route");

const KEY = "0f8fad5b-d9cb-469f-a165-70867728950e";
const user = {
	id: "user1",
	name: "Ian",
	lastName: null,
	email: "ian@example.com",
	image: null,
	authSessionVersion: 3,
};

const call = (next: string, authorization?: string) =>
	GET(
		new Request(
			`https://cap.example.com/api/mobile-web/session?next=${encodeURIComponent(next)}`,
			{ headers: authorization ? { authorization } : {} },
		),
	);

describe("mobile web session", () => {
	beforeEach(() => {
		state.rows = [];
	});

	it("sends a request without the app's key to the login page", async () => {
		state.rows = [user];
		const response = await call("/s/abc");
		expect(response.status).toBe(303);
		expect(response.headers.get("location")).toBe(
			"https://cap.example.com/login?next=%2Fs%2Fabc",
		);
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("rejects an unknown key", async () => {
		const response = await call("/s/abc", `Bearer ${KEY}`);
		expect(response.headers.get("location")).toContain("/login");
		expect(response.headers.get("set-cookie")).toBeNull();
	});

	it("signs the web view in and lands on the page", async () => {
		state.rows = [user];
		const response = await call("/s/abc?tab=ask", `Bearer ${KEY}`);
		expect(response.headers.get("location")).toBe(
			"https://cap.example.com/s/abc?tab=ask",
		);
		const cookie = response.headers.get("set-cookie") ?? "";
		const token = /next-auth\.session-token=([^;]+)/.exec(cookie)?.[1];
		expect(cookie).toMatch(/HttpOnly/i);
		const decoded = await decode({ token: token ?? "", secret: SECRET });
		expect(decoded).toMatchObject({
			id: "user1",
			email: "ian@example.com",
			sessionVersion: 3,
			authMethod: "mobile",
		});
		expect(decoded?.authTime).toBeUndefined();
	});

	it("never redirects off the site", async () => {
		state.rows = [user];
		for (const next of [
			"//evil.test/x",
			"https://evil.test/",
			"/\\evil.test",
		]) {
			const response = await call(next, `Bearer ${KEY}`);
			expect(new URL(response.headers.get("location") ?? "").origin).toBe(
				"https://cap.example.com",
			);
		}
	});

	it("refuses blocked accounts", async () => {
		state.rows = [{ ...user, email: "blocked@example.com" }];
		const response = await call("/s/abc", `Bearer ${KEY}`);
		expect(response.headers.get("set-cookie")).toBeNull();
	});
});
