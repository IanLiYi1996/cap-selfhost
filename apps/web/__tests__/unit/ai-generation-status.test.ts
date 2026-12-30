import { expect, it } from "vitest";
import { currentAiStatus } from "@/lib/ai-generation-status";

const now = new Date("2026-12-30T12:00:00Z");
const ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
const status = (aiGenerationStatus: string | undefined, updatedAt: Date) =>
	currentAiStatus(
		{ metadata: { aiGenerationStatus } as never, updatedAt },
		now,
	);

it.each(["QUEUED", "PROCESSING"])("believes %s for an hour only", (running) => {
	expect(status(running, ago(59))).toBe(running);
	expect(status(running, ago(61))).toBe("ERROR");
});

it("leaves finished ones as they are, however old", () => {
	for (const finished of ["COMPLETE", "ERROR", "SKIPPED"]) {
		expect(status(finished, ago(10_000))).toBe(finished);
	}
	expect(status(undefined, ago(10_000))).toBeNull();
	expect(currentAiStatus({ metadata: null, updatedAt: now }, now)).toBeNull();
});
