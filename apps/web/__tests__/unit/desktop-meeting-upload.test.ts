import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	user: { id: "user-1", activeOrganizationId: "org-1" } as {
		id: string;
		activeOrganizationId: string | null;
	},
	create: vi.fn(),
	start: vi.fn(),
}));

vi.mock("@cap/env", () => ({
	serverEnv: () => ({ WEB_URL: "https://cap.test" }),
}));
vi.mock("@/app/api/utils", async () => {
	const { createMiddleware } = await import("hono/factory");
	return {
		withAuth: createMiddleware(async (c, next) => {
			c.set("user", mocks.user);
			await next();
		}),
	};
});
vi.mock("@/lib/server-processing-upload", () => ({
	createServerProcessingUpload: mocks.create,
}));
vi.mock("@/lib/server-processing-start", () => ({
	startServerProcessing: mocks.start,
}));

import { app } from "@/app/api/desktop/[...route]/meeting-upload";

const post = (path: string, body: unknown) =>
	app.request(`https://cap.test${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});

describe("desktop meeting upload", () => {
	beforeEach(() => {
		mocks.create.mockReset();
		mocks.start.mockReset();
		mocks.user.activeOrganizationId = "org-1";
	});

	it("creates an audio Cap in the active organization", async () => {
		mocks.create.mockResolvedValue({
			id: "video-1",
			rawFileKey: "user-1/video-1/raw-upload.mp3",
			bucketId: null,
			uploadTarget: {
				type: "put",
				url: "https://s3.test/put",
				headers: { "Content-Type": "audio/mpeg" },
			},
		});
		const response = await post("/", {
			format: "mp3",
			title: "周会",
			durationSecs: 3601.4,
		});
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			videoId: "video-1",
			rawFileKey: "user-1/video-1/raw-upload.mp3",
			bucketId: null,
			upload: {
				url: "https://s3.test/put",
				headers: { "Content-Type": "audio/mpeg" },
			},
			shareUrl: "https://cap.test/s/video-1",
		});
		expect(mocks.create).toHaveBeenCalledWith(mocks.user, {
			audio: "mp3",
			title: "周会",
			duration: 3601,
			orgId: "org-1",
		});
	});

	it("rejects formats that are not audio", async () => {
		expect((await post("/", { format: "mp4" })).status).toBe(400);
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("needs an organization and a plan that allows uploads", async () => {
		mocks.user.activeOrganizationId = null;
		expect((await post("/", { format: "ogg" })).status).toBe(400);
		mocks.user.activeOrganizationId = "org-1";
		mocks.create.mockRejectedValue(new Error("upgrade_required"));
		expect((await post("/", { format: "ogg" })).status).toBe(402);
	});

	it("starts processing once the file is in place", async () => {
		mocks.start.mockResolvedValue({ success: true });
		const body = {
			videoId: "video-1",
			rawFileKey: "user-1/video-1/raw-upload.mp3",
			bucketId: null,
		};
		const response = await post("/complete", body);
		expect(response.status).toBe(200);
		expect(mocks.start).toHaveBeenCalledWith(mocks.user, body);

		mocks.start.mockRejectedValue(new Error("Unauthorized"));
		expect((await post("/complete", body)).status).toBe(403);
	});
});
