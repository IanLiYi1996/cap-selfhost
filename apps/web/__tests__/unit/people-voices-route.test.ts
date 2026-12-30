import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	user: vi.fn(),
	crossSite: vi.fn(),
	add: vi.fn(),
	finish: vi.fn(),
	list: vi.fn(),
	remove: vi.fn(),
	write: vi.fn(),
	start: vi.fn(),
	identify: vi.fn(),
	pending: vi.fn(),
	dismiss: vi.fn(),
	limited: vi.fn(),
	progress: vi.fn(),
	configured: true,
}));
vi.mock("@cap/database/auth/session", () => ({ getCurrentUser: mocks.user }));
vi.mock("@cap/database/auth/request-site", () => ({
	isCrossSiteCookieWrite: mocks.crossSite,
}));
vi.mock("@/lib/speakers/store", () => ({
	pendingSuggestions: mocks.pending,
	dismissSuggestion: mocks.dismiss,
	searchProgress: mocks.progress,
}));
vi.mock("@/lib/speakers/voice-store", () => ({
	addVoiceUpload: mocks.add,
	finishVoiceUpload: mocks.finish,
	listVoices: mocks.list,
	removeVoice: mocks.remove,
}));
vi.mock("@/lib/speakers/voice-files", () => ({
	voiceFiles: () => ({ write: mocks.write, remove: async () => {} }),
}));
vi.mock("@/lib/speakers/voice-task", () => ({
	uploadKey: (id: string) => `uploads/${id}`,
	voicesConfigured: () => mocks.configured,
}));
vi.mock("@/lib/speakers/queue", () => ({
	queueIdentifyPeople: mocks.identify,
}));
vi.mock("@/lib/ai/memory-rate-limit", () => ({
	createRateLimiter: () => mocks.limited,
}));
vi.mock("@/workflows/voice-upload", () => ({ voiceUploadWorkflow: "upload" }));
vi.mock("workflow/api", () => ({ start: mocks.start }));

import { DELETE, GET } from "@/app/api/people/[personId]/voices/route";
import { POST as IDENTIFY } from "@/app/api/people/identify/route";
import {
	GET as PENDING,
	POST as REFUSE,
} from "@/app/api/people/suggestions/route";
import { POST } from "@/app/api/people/voices/route";

const url = "https://cap.test/api";
const props = { params: Promise.resolve({ personId: "p1" }) };
const audio = (type = "audio/webm", size = 10) =>
	new File([new Uint8Array(size)], "voice", { type });
const upload = (fields: Record<string, string | File>) => {
	const body = new FormData();
	for (const [name, value] of Object.entries(fields)) body.append(name, value);
	return POST(sized(body));
};
const sized = (body: FormData, length = "1000") =>
	new Request(url, {
		method: "POST",
		body,
		headers: { "Content-Length": length },
	});
const good = () => ({ name: " 张三 ", agreed: "true", audio: audio() });
const json = (method: string, body: unknown) =>
	new Request(url, { method, body: JSON.stringify(body) });

beforeEach(() => {
	vi.resetAllMocks();
	mocks.user.mockResolvedValue({ id: "me" });
	mocks.crossSite.mockReturnValue(false);
	mocks.add.mockResolvedValue({ id: "u1", personId: "p1" });
	mocks.configured = true;
	mocks.limited.mockReturnValue(false);
	mocks.progress.mockResolvedValue(0);
	mocks.identify.mockResolvedValue(3);
	mocks.dismiss.mockResolvedValue(true);
	mocks.remove.mockResolvedValue(true);
});

describe("adding a voice", () => {
	it("stores the audio for a moment and starts reading it", async () => {
		const response = await upload(good());
		expect(await response.json()).toEqual({ id: "u1", personId: "p1" });
		expect(mocks.add).toHaveBeenCalledWith("me", "张三");
		expect(mocks.write).toHaveBeenCalledWith(
			"uploads/u1",
			expect.anything(),
			"audio/webm",
		);
		expect(mocks.start).toHaveBeenCalledWith("upload", [{ uploadId: "u1" }]);
	});

	it.each([
		["without consent", { agreed: "" }, 422],
		["without a usable name", { name: "a:b" }, 422],
		["that is not audio", { audio: audio("image/png") }, 422],
		["that is empty", { audio: audio("audio/webm", 0) }, 422],
		[
			"that is too large",
			{ audio: audio("audio/webm", 26 * 1024 * 1024) },
			413,
		],
	])("refuses one %s", async (_, change, status) => {
		expect((await upload({ ...good(), ...change })).status).toBe(status);
		expect(mocks.add).not.toHaveBeenCalled();
	});

	it("does not even read a body that is too large or of unknown size", async () => {
		const large = sized(new FormData(), String(27 * 1024 * 1024));
		const read = vi.spyOn(large, "formData");
		expect((await POST(large)).status).toBe(413);
		const unknown = new Request(url, { method: "POST", body: new FormData() });
		const readUnknown = vi.spyOn(unknown, "formData");
		expect((await POST(unknown)).status).toBe(411);
		expect(read).not.toHaveBeenCalled();
		expect(readUnknown).not.toHaveBeenCalled();
	});

	it("knows a file by its ending when the browser does not", async () => {
		const file = new File(["x"], "voice.m4a", { type: "" });
		expect((await upload({ ...good(), audio: file })).status).toBe(200);
		const other = new File(["x"], "voice.exe", { type: "" });
		expect((await upload({ ...good(), audio: other })).status).toBe(422);
	});

	it("takes audio inside a video container", async () => {
		const response = await upload({ ...good(), audio: audio("video/webm") });
		expect(response.status).toBe(200);
	});

	it("says when there are enough, too many at once, or none possible", async () => {
		mocks.add.mockResolvedValue(null);
		expect((await upload(good())).status).toBe(409);
		mocks.limited.mockReturnValue(true);
		expect((await upload(good())).status).toBe(429);
		mocks.configured = false;
		expect((await upload(good())).status).toBe(422);
	});

	it("marks it failed when it cannot be read", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		mocks.write.mockRejectedValue(new Error("张三"));
		expect((await upload(good())).status).toBe(500);
		expect(mocks.finish).toHaveBeenCalledWith("u1", { reason: "error" });
		expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
		log.mockRestore();
	});
});

describe("a person's voices", () => {
	it("are listed for their user", async () => {
		mocks.list.mockResolvedValue([{ videoId: "v1" }]);
		expect(await (await GET(new Request(url), props)).json()).toEqual({
			voices: [{ videoId: "v1" }],
		});
		mocks.list.mockResolvedValue(null);
		expect((await GET(new Request(url), props)).status).toBe(404);
	});

	it.each([
		[{ uploadId: "u1" }, { uploadId: "u1" }],
		[
			{ videoId: "v1", label: "A" },
			{ videoId: "v1", label: "A" },
		],
	])("are removed one by one", async (body, voice) => {
		expect((await DELETE(json("DELETE", body), props)).status).toBe(200);
		expect(mocks.remove).toHaveBeenCalledWith("me", "p1", voice);
	});

	it("are not removed without saying which", async () => {
		expect((await DELETE(json("DELETE", {}), props)).status).toBe(422);
		mocks.remove.mockResolvedValue(false);
		expect(
			(await DELETE(json("DELETE", { uploadId: "u9" }), props)).status,
		).toBe(404);
	});
});

describe("recognising people", () => {
	it("lists what waits for an answer, and takes a no", async () => {
		mocks.pending.mockResolvedValue([]);
		mocks.progress.mockResolvedValue(2);
		expect(await (await PENDING()).json()).toEqual({
			suggestions: [],
			running: 2,
		});
		const no = { videoId: "v1", label: "A", name: "张三" };
		expect((await REFUSE(json("POST", no))).status).toBe(200);
		expect(mocks.dismiss).toHaveBeenCalledWith("me", "v1", "A", "张三");
		expect((await REFUSE(json("POST", { label: "A" }))).status).toBe(422);
	});

	it("looks through the recordings when asked", async () => {
		expect(await (await IDENTIFY(json("POST", {}))).json()).toEqual({
			started: 3,
		});
		mocks.limited.mockReturnValue(true);
		expect((await IDENTIFY(json("POST", {}))).status).toBe(429);
	});
});

it("is only for the signed in user on this site", async () => {
	mocks.user.mockResolvedValue(null);
	for (const respond of [
		() => upload(good()),
		() => GET(new Request(url), props),
		() => DELETE(json("DELETE", { uploadId: "u1" }), props),
		() => PENDING(),
		() => REFUSE(json("POST", {})),
		() => IDENTIFY(json("POST", {})),
	]) {
		expect((await respond()).status).toBe(401);
	}
	mocks.user.mockResolvedValue({ id: "me" });
	mocks.crossSite.mockReturnValue(true);
	expect((await upload(good())).status).toBe(401);
	expect((await IDENTIFY(json("POST", {}))).status).toBe(401);
});

it("never lets a database error out with the names in it", async () => {
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const broken = () => Promise.reject(new Error("params: 张三"));
	for (const mock of [
		mocks.add,
		mocks.list,
		mocks.remove,
		mocks.pending,
		mocks.dismiss,
		mocks.identify,
	]) {
		mock.mockImplementation(broken);
	}
	for (const respond of [
		() => upload(good()),
		() => GET(new Request(url), props),
		() => DELETE(json("DELETE", { uploadId: "u1" }), props),
		() => PENDING(),
		() => REFUSE(json("POST", { videoId: "v1", label: "A", name: "张三" })),
		() => IDENTIFY(json("POST", {})),
	]) {
		const response = await respond();
		expect(response.status).toBe(500);
		expect(await response.text()).not.toContain("张三");
	}
	expect(log.mock.calls.flat().map(String).join()).not.toContain("张三");
	log.mockRestore();
});
