import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	user: vi.fn(),
	crossSite: vi.fn(),
	list: vi.fn(),
	rename: vi.fn(),
	merge: vi.fn(),
	remove: vi.fn(),
	removeAlias: vi.fn(),
	reindex: vi.fn(),
	forget: vi.fn(),
}));
vi.mock("@cap/database/auth/session", () => ({ getCurrentUser: mocks.user }));
vi.mock("@cap/database/auth/request-site", () => ({
	isCrossSiteCookieWrite: mocks.crossSite,
}));
vi.mock("@/lib/speakers/store", () => ({
	listPeople: mocks.list,
	renamePerson: mocks.rename,
	mergePeople: mocks.merge,
	deletePerson: mocks.remove,
	removeAlias: mocks.removeAlias,
}));
vi.mock("@/lib/speakers/voice-task", () => ({ voicesConfigured: () => true }));
vi.mock("@/lib/speakers/voice-store", () => ({ forgetVoice: mocks.forget }));
vi.mock("@/lib/knowledge/queue", () => ({
	queueKnowledgeIndex: mocks.reindex,
}));

import { DELETE, PATCH } from "@/app/api/people/[personId]/route";
import { GET } from "@/app/api/people/route";

const props = { params: Promise.resolve({ personId: "p1" }) };
const patch = (body: unknown) =>
	PATCH(
		new Request("https://cap.test/api", {
			method: "PATCH",
			body: JSON.stringify(body),
		}),
		props,
	);
const remove = () =>
	DELETE(new Request("https://cap.test/api", { method: "DELETE" }), props);

beforeEach(() => {
	vi.resetAllMocks();
	mocks.user.mockResolvedValue({ id: "me" });
	mocks.crossSite.mockReturnValue(false);
	mocks.list.mockResolvedValue([{ id: "p1", name: "张三" }]);
	mocks.rename.mockResolvedValue(["v1", "v2"]);
	mocks.merge.mockResolvedValue(["v3"]);
	mocks.remove.mockResolvedValue(["v4"]);
});

describe("people", () => {
	it("are listed for their user only", async () => {
		expect(await (await GET()).json()).toEqual({
			people: [{ id: "p1", name: "张三" }],
			voicesAvailable: true,
		});
		expect(mocks.list).toHaveBeenCalledWith("me");
		mocks.user.mockResolvedValue(null);
		expect((await GET()).status).toBe(401);
	});

	it("can be renamed, merged and deleted, which updates search", async () => {
		expect((await patch({ name: " 张叁 " })).status).toBe(200);
		expect(mocks.rename).toHaveBeenCalledWith("me", "p1", "张叁");
		expect((await patch({ mergeInto: "p2" })).status).toBe(200);
		expect(mocks.merge).toHaveBeenCalledWith("me", "p1", "p2");
		expect((await remove()).status).toBe(200);
		expect(mocks.remove).toHaveBeenCalledWith("me", "p1");
		expect(mocks.reindex.mock.calls.flat()).toEqual(["v1", "v2", "v3", "v4"]);
	});

	it("can lose a wrong spelling", async () => {
		mocks.removeAlias.mockResolvedValue([]);
		expect((await patch({ removeAlias: "Zhang, San" })).status).toBe(200);
		expect(mocks.removeAlias).toHaveBeenCalledWith("me", "p1", "Zhang, San");
	});

	it("of someone else do not exist", async () => {
		mocks.rename.mockResolvedValue(null);
		mocks.merge.mockResolvedValue(null);
		mocks.remove.mockResolvedValue(null);
		expect((await patch({ name: "x" })).status).toBe(404);
		expect((await patch({ mergeInto: "p2" })).status).toBe(404);
		expect((await remove()).status).toBe(404);
		expect(mocks.reindex).not.toHaveBeenCalled();
	});

	it("are not changed by bad input or other sites", async () => {
		expect((await patch({ name: "a:b" })).status).toBe(422);
		expect((await patch({})).status).toBe(422);
		mocks.crossSite.mockReturnValue(true);
		expect((await patch({ name: "x" })).status).toBe(401);
		expect((await remove()).status).toBe(401);
		expect(mocks.rename).not.toHaveBeenCalled();
	});
});

it("forgets a voice, but only of the user's own people", async () => {
	mocks.forget.mockResolvedValue([]);
	expect((await patch({ forgetVoice: true })).status).toBe(200);
	expect(mocks.forget).toHaveBeenCalledWith("me", "p1");
	expect(mocks.rename).not.toHaveBeenCalled();
	mocks.forget.mockResolvedValue(null);
	expect((await patch({ forgetVoice: true })).status).toBe(404);
});
