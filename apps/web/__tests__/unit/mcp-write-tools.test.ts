import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));
vi.mock("@cap/env", () => ({
	buildEnv: { NEXT_PUBLIC_IS_CAP: "true" },
	serverEnv: () => ({ WEB_URL: "https://cap.so" }),
}));
vi.mock("@/lib/mcp-auth", () => ({
	authenticateMcpBearer: async (authorization: string | null) => {
		if (authorization === "Bearer reader")
			return { userId: "owner", clientId: "client", scopes: ["caps:read"] };
		if (authorization === "Bearer writer")
			return {
				userId: "owner",
				clientId: "client",
				scopes: ["caps:read", "caps:write"],
			};
		return null;
	},
	mcpIssuer: () => "https://cap.so",
	mcpResource: () => "https://cap.so/api/mcp",
	mcpProtectedResourceMetadataUrl: () =>
		"https://cap.so/.well-known/oauth-protected-resource/api/mcp",
}));
vi.mock("@/lib/mcp-data", () => ({}));
vi.mock("@/lib/mcp-files", () => ({}));

const toolNames = async (token: string) => {
	const { POST } = await import("@/app/api/mcp/route");
	const response = await POST(
		new Request("https://cap.so/api/mcp", {
			method: "POST",
			headers: {
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/list",
				params: {},
			}),
		}),
	);
	const data = (await response.text())
		.split("\n")
		.find((line) => line.startsWith("data: "));
	return (
		JSON.parse(data?.slice(6) ?? "").result.tools as { name: string }[]
	).map((tool) => tool.name);
};

const WRITE_TOOLS = [
	"caps_upload_start",
	"caps_upload_complete",
	"caps_material_upload_start",
	"caps_material_upload_complete",
];

describe("MCP write tools", () => {
	it("are hidden from read-only tokens", async () => {
		const names = await toolNames("reader");
		expect(names).toContain("caps_download");
		for (const name of WRITE_TOOLS) expect(names).not.toContain(name);
	});

	it("are listed for tokens with caps:write", async () => {
		const names = await toolNames("writer");
		for (const name of WRITE_TOOLS) expect(names).toContain(name);
	});

	it("advertise both scopes when a token is missing", async () => {
		const { POST } = await import("@/app/api/mcp/route");
		const response = await POST(
			new Request("https://cap.so/api/mcp", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: "{}",
			}),
		);
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toContain(
			'scope="caps:read caps:write"',
		);
	});

	it("accept the public host forwarded by the proxy and refuse others", async () => {
		const { POST } = await import("@/app/api/mcp/route");
		const call = (forwardedHost: string) =>
			POST(
				new Request("http://internal-alb.local/api/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Forwarded-Host": forwardedHost,
					},
					body: "{}",
				}),
			);
		expect((await call("cap.so")).status).toBe(401);
		expect((await call("evil.example")).status).toBe(421);
	});
});
