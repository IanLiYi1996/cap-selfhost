import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	user: vi.fn(),
	role: vi.fn(),
	crossSite: vi.fn(() => false),
	views: vi.fn(),
	save: vi.fn(),
	resolveKey: vi.fn(),
	recordTest: vi.fn(),
	useDefault: vi.fn(),
	testService: vi.fn(),
	env: {} as Record<string, string>,
}));

vi.mock("@cap/database/auth/session", () => ({ getCurrentUser: mocks.user }));
vi.mock("@cap/database/auth/request-site", () => ({
	isCrossSiteCookieWrite: mocks.crossSite,
}));
vi.mock("@/lib/organization-admin", () => ({ organizationRole: mocks.role }));
vi.mock("@/lib/transcription/service-store", () => ({
	serviceViews: mocks.views,
	saveService: mocks.save,
	resolveKey: mocks.resolveKey,
	recordTest: mocks.recordTest,
	useDeploymentDefault: mocks.useDefault,
}));
vi.mock("@/lib/transcription/service-test", () => ({
	testService: mocks.testService,
}));
vi.mock("@cap/env", () => ({ serverEnv: () => mocks.env, buildEnv: {} }));

import { GET, PUT } from "@/app/api/organization/transcription-service/route";
import { POST } from "@/app/api/organization/transcription-service/test/route";

const key = "sk-secret-key-1";
const config = {
	kind: "openai",
	baseUrl: "https://asr.example.com/v1",
	model: "large-v3",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
};
const send = (body: unknown) =>
	new Request("https://cap.example.com/api", {
		method: "POST",
		body: typeof body === "string" ? body : JSON.stringify(body),
	});
const custom = {
	use: "custom",
	config,
	key: { action: "replace", key },
	active: true,
};

beforeEach(() => {
	vi.resetAllMocks();
	mocks.crossSite.mockReturnValue(false);
	mocks.user.mockResolvedValue({ id: "user", activeOrganizationId: "org" });
	mocks.role.mockResolvedValue("admin");
	mocks.views.mockResolvedValue([]);
	mocks.save.mockResolvedValue({ ok: true });
	mocks.resolveKey.mockResolvedValue({ ok: true, key });
	mocks.testService.mockResolvedValue({ passed: true });
	mocks.env = { TRANSCRIPTION_BACKEND: "transcribe" };
});

describe("GET", () => {
	it("lets members look but not change", async () => {
		mocks.role.mockResolvedValue("member");
		const response = await GET();
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			canEdit: false,
			deploymentDefault: "Amazon Transcribe",
			services: [],
		});
	});

	it("needs a session", async () => {
		mocks.user.mockResolvedValue(null);
		expect((await GET()).status).toBe(401);
	});
});

describe.each([
	["PUT", PUT, custom],
	["test", POST, { config, key: custom.key }],
])("%s", (_, handler, body) => {
	it("is for owners and admins of the site itself", async () => {
		mocks.role.mockResolvedValue("member");
		expect((await handler(send(body))).status).toBe(403);
		mocks.role.mockResolvedValue("owner");
		mocks.crossSite.mockReturnValue(true);
		expect((await handler(send(body))).status).toBe(401);
		mocks.crossSite.mockReturnValue(false);
		mocks.user.mockResolvedValue(null);
		expect((await handler(send(body))).status).toBe(401);
		expect(mocks.save).not.toHaveBeenCalled();
		expect(mocks.testService).not.toHaveBeenCalled();
	});

	it("refuses settings that cannot work", async () => {
		for (const bad of [
			"{",
			{ ...body, config: { ...config, baseUrl: "nope" } },
			{ ...body, key: { action: "steal" } },
			{ ...body, key: { action: "replace" } },
		]) {
			expect((await handler(send(bad))).status).toBe(422);
		}
		expect(mocks.save).not.toHaveBeenCalled();
		expect(mocks.testService).not.toHaveBeenCalled();
	});
});

describe("PUT", () => {
	it("saves and answers with the new state, without the key", async () => {
		const response = await PUT(send(custom));
		expect(response.status).toBe(200);
		expect(mocks.save).toHaveBeenCalledWith(
			"org",
			"user",
			config,
			custom.key,
			true,
		);
		expect(await response.text()).not.toContain(key);
	});

	it("passes a refusal on", async () => {
		mocks.save.mockResolvedValue({ ok: false, error: "Test first" });
		const response = await PUT(send(custom));
		expect(response.status).toBe(422);
		expect(await response.json()).toEqual({ error: "Test first" });
	});

	it("goes back to the deployment default", async () => {
		expect((await PUT(send({ use: "default" }))).status).toBe(200);
		expect(mocks.useDefault).toHaveBeenCalledWith("org", "user");
		expect(mocks.save).not.toHaveBeenCalled();
	});
});

describe("test", () => {
	it("tests with the resolved key and records the result", async () => {
		const response = await POST(send({ config, key: { action: "keep" } }));
		expect(await response.json()).toEqual({ passed: true });
		expect(mocks.testService).toHaveBeenCalledWith(config, key);
		expect(mocks.recordTest).toHaveBeenCalledWith("org", "user", config, key, {
			passed: true,
		});
	});

	it("does not send a saved key to a new address", async () => {
		mocks.resolveKey.mockResolvedValue({ ok: false, error: "Enter it again" });
		const response = await POST(send({ config, key: { action: "keep" } }));
		expect(response.status).toBe(422);
		expect(mocks.testService).not.toHaveBeenCalled();
	});
});
