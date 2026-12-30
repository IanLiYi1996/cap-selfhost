import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { expect, it } from "vitest";

const ROOT = join(__dirname, "../..");
// These write the stored transcript, need its labels, or never look at who
// speaks in it.
const USES_LABELS = [
	"actions/videos/get-available-translations.ts",
	"lib/live-transcribe-runner.ts",
	"lib/speakers/recording.ts",
	"lib/speakers/transcript.ts",
	"workflows/edit-video.ts",
	"workflows/transcribe.ts",
	"workflows/visual-timeline.ts",
];

const sources = (directory: string): string[] =>
	readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (entry.isDirectory()) return sources(path);
		return /\.tsx?$/.test(entry.name) ? [path] : [];
	});

// A reader that skips the names would show "Speaker A" again, unnoticed.
it("every reader of the transcript goes through the speaker names", () => {
	const readers = ["actions", "app", "lib", "workflows"]
		.flatMap((directory) => sources(join(ROOT, directory)))
		.map((path) => ({
			path: relative(ROOT, path),
			source: readFileSync(path, "utf8"),
		}))
		.filter(({ source }) => source.includes("/transcription.vtt"));
	expect(readers.length).toBeGreaterThan(10);
	expect(
		readers
			.filter(({ path }) => !USES_LABELS.includes(path))
			.filter(({ source }) => !source.includes("@/lib/speakers/"))
			.map(({ path }) => path),
	).toEqual([]);
});
