import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@cap/env", () => ({
	buildEnv: { NEXT_PUBLIC_IS_CAP: "true" },
	serverEnv: () => ({ WEB_URL: "https://cap.so" }),
}));
const principal = (scopes: string[]) => ({
	tokenId: "token",
	userId: "owner",
	clientId: "client",
	email: "owner@example.com",
	activeOrganizationId: "org",
	scopes,
	expiresAt: new Date(Date.now() + 60_000),
});
vi.mock("@/lib/mcp-auth", () => ({
	authenticateMcpBearer: async (authorization: string | null) =>
		authorization === "Bearer reader"
			? principal(["caps:read"])
			: authorization === "Bearer uploader"
				? principal(["caps:read", "caps:upload"])
				: null,
	mcpIssuer: () => "https://cap.so",
	mcpResource: () => "https://cap.so/api/mcp",
	mcpProtectedResourceMetadataUrl: () =>
		"https://cap.so/.well-known/oauth-protected-resource/api/mcp",
}));
vi.mock("@/lib/mcp-data", () => ({}));
vi.mock("@/lib/mcp-files", () => ({}));

const post = async (
	token: string | null,
	url = "https://cap.so/api/mcp",
	headers: Record<string, string> = {},
) => {
	const { POST } = await import("@/app/api/mcp/route");
	return POST(
		new Request(url, {
			method: "POST",
			headers: {
				...(token ? { Authorization: `Bearer ${token}` } : {}),
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...headers,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {},
			}),
		}),
	);
};

const tools = async (token: string) => {
	const data = (await (await post(token)).text())
		.split("\n")
		.find((line) => line.startsWith("data: "));
	return JSON.parse(data?.slice(6) ?? "").result.tools as {
		name: string;
		inputSchema: { required?: string[] };
	}[];
};

const READ = [
	"caps_download",
	"caps_materials",
	"caps_material_text",
	"knowledge_search",
];
const UPLOAD = ["caps_material_upload_start", "caps_material_upload_complete"];

describe("this fork's MCP tools", () => {
	it("offers downloads, materials and knowledge search to read-only tokens", async () => {
		const names = (await tools("reader")).map((tool) => tool.name);
		for (const name of READ) expect(names).toContain(name);
		for (const name of UPLOAD) expect(names).not.toContain(name);
	});

	it("offers adding materials with caps:upload, behind the user's confirmation", async () => {
		const listed = await tools("uploader");
		for (const name of UPLOAD) {
			const tool = listed.find((candidate) => candidate.name === name);
			expect(tool?.inputSchema.required).toContain("confirmed");
		}
	});

	it("accepts the public host CloudFront forwards and refuses others", async () => {
		const at = (host: string) =>
			post(null, "http://internal-alb.local/api/mcp", {
				"X-Forwarded-Host": host,
			});
		expect((await at("cap.so")).status).toBe(401);
		expect((await at("evil.example")).status).toBe(421);
	});
});
