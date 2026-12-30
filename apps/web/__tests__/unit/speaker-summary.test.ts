import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	start: vi.fn(),
	aiConfigured: true,
	video: {} as Record<string, unknown>,
	owner: { email: "me@test", stripeSubscriptionStatus: "active" } as Record<
		string,
		unknown
	> | null,
	writes: [] as unknown[],
	conflicts: 0,
}));

vi.mock("@/lib/generate-ai", () => ({ startAiGeneration: mocks.start }));
vi.mock("@/lib/ai/provider", () => ({
	isAiConfigured: () => mocks.aiConfigured,
}));
vi.mock("@/utils/flags", () => ({
	isAiGenerationEnabled: async (user: { stripeSubscriptionStatus?: string }) =>
		user.stripeSubscriptionStatus === "active",
}));
vi.mock("drizzle-orm", async (importOriginal) => {
	const original = await importOriginal<typeof import("drizzle-orm")>();
	return {
		...original,
		and: () => undefined,
		sql: Object.assign(
			(_: TemplateStringsArray, ...values: unknown[]) =>
				values.filter(
					(value) => typeof value !== "object" || Array.isArray(value),
				),
			{ raw: original.sql.raw },
		),
	};
});
vi.mock("@cap/database", async () => {
	const { videos } = await import("@cap/database/schema");
	return {
		db: () => ({
			select: () => ({
				from: (table: unknown) => ({
					where: async () => (table === videos ? [mocks.video] : [mocks.owner]),
				}),
			}),
			update: () => ({
				set: (values: unknown) => ({
					where: async () => {
						if (mocks.conflicts-- > 0) return [{ affectedRows: 0 }];
						mocks.writes.push(values);
						return [{ affectedRows: 1 }];
					},
				}),
			}),
		}),
	};
});

import { CONFIRMED_NAMES_NOTE } from "@/lib/speakers/labels";
import { updateSummaryForNames } from "@/lib/speakers/summary";
import {
	VIDEO_QA_INSTRUCTIONS,
	videoQaInstructions,
} from "@/lib/video-qa/prompt";

const update = (
	metadata: Record<string, unknown>,
	{ names = { A: "张三" }, before = {}, allowed = true } = {} as {
		names?: Record<string, string>;
		before?: Record<string, string>;
		allowed?: boolean;
	},
) => {
	mocks.video = { id: "v1", ownerId: "me", updatedAt: new Date(), metadata };
	return updateSummaryForNames(
		{ id: "v1", ownerId: "me" },
		{ names, before, mayGenerate: async () => allowed },
	);
};
const written = () => JSON.stringify(mocks.writes);
const done = {
	aiGenerationStatus: "COMPLETE",
	summary: "Speaker A 决定，Speaker B 同意",
	chapters: [{ title: "Speaker A 的计划", start: 0 }],
};

beforeEach(() => {
	mocks.start.mockReset().mockResolvedValue({ success: true, message: "" });
	mocks.aiConfigured = true;
	mocks.owner = { email: "me@test", stripeSubscriptionStatus: "active" };
	mocks.writes.length = 0;
	mocks.conflicts = 0;
});

describe("the summary after names were saved", () => {
	it("is written again", async () => {
		expect(await update(done)).toBe("updating");
		expect(mocks.start).toHaveBeenCalledWith("v1", "me", { regenerate: true });
		expect(mocks.writes).toEqual([]);
	});

	it("keeps a person's own text and swaps only the labels", async () => {
		mocks.conflicts = 1;
		expect(await update({ ...done, summaryManuallyEdited: true })).toBe("kept");
		expect(mocks.start).not.toHaveBeenCalled();
		expect(written()).toContain("张三 决定，Speaker B 同意");
		expect(written()).toContain("张三 的计划");
	});

	it("swaps labels in chapters a person wrote, and rewrites the rest", async () => {
		expect(await update({ ...done, chaptersManuallyEdited: true })).toBe(
			"updating",
		);
		expect(written()).toContain("张三 的计划");
		expect(written()).not.toContain("决定");
		expect(mocks.start).toHaveBeenCalledTimes(1);
	});

	it.each(["QUEUED", "PROCESSING"])(
		"waits for one that is %s",
		async (aiGenerationStatus) => {
			expect(await update({ ...done, aiGenerationStatus })).toBe("busy");
			expect(mocks.start).not.toHaveBeenCalled();
		},
	);

	it("only swaps labels where summaries are not available", async () => {
		mocks.owner = { email: "me@test" };
		expect(await update(done)).toBe("unavailable");
		mocks.aiConfigured = false;
		expect(await update(done)).toBe("unavailable");
		expect(mocks.start).not.toHaveBeenCalled();
		expect(written()).toContain("张三 决定");
	});

	it("corrects and removes names in text a person edited", async () => {
		const edited = {
			...done,
			summary: "张三 负责",
			summaryManuallyEdited: true,
		};
		await update(edited, { names: { A: "李四" }, before: { A: "张三" } });
		expect(written()).toContain("李四 负责");
		mocks.writes.length = 0;
		await update(edited, { names: {}, before: { A: "张三" } });
		expect(written()).toContain("Speaker A 负责");
	});

	it("limits only writing again, not swapping names", async () => {
		expect(await update(done, { allowed: false })).toBe("limited");
		expect(mocks.start).not.toHaveBeenCalled();
		expect(
			await update(
				{ ...done, summaryManuallyEdited: true },
				{ allowed: false },
			),
		).toBe("kept");
	});

	it("says so when it could not be started", async () => {
		mocks.start.mockResolvedValue({ success: false, message: "x" });
		expect(await update(done)).toBe("unavailable");
	});
});

describe("answers about a recording", () => {
	it("use confirmed names, and are asked as before without any", () => {
		expect(videoQaInstructions(false)).toBe(VIDEO_QA_INSTRUCTIONS);
		expect(videoQaInstructions(true)).toContain(CONFIRMED_NAMES_NOTE);
		expect(videoQaInstructions(true)).not.toContain(
			"Speaker identity is not known",
		);
		expect(videoQaInstructions(true)).toContain("treat the label as a hint");
	});
});
