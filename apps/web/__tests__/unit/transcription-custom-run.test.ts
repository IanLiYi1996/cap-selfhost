import { execFile } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getFfmpegPath, transcodeForTranscription } from "@/lib/audio-extract";
import {
	maxChunkSeconds,
	type ResultStore,
	runCustomTranscription,
} from "@/lib/transcription/custom-run";
import { NoSpokenAudioError } from "@/lib/transcription/normalize";
import type { TranscriptionServiceConfig } from "@/lib/transcription/service-config";
import type { TranscriptResult } from "@/lib/transcription/words";

const run = promisify(execFile);
let folder = "";
let short = "";
let long = "";

const config: TranscriptionServiceConfig = {
	kind: "openai",
	baseUrl: "https://asr.example.com/v1",
	model: "large-v3",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
};
const inChunks = { ...config, maxChunkMinutes: 3 };

const sine = async (name: string, seconds: number, args: string[]) => {
	const path = join(folder, name);
	await run(getFfmpegPath(), [
		"-f",
		"lavfi",
		"-i",
		`sine=frequency=300:sample_rate=44100:duration=${seconds}`,
		"-ac",
		"2",
		...args,
		path,
	]);
	return path;
};

beforeAll(async () => {
	folder = await fs.mkdtemp(join(tmpdir(), "custom-run-"));
	short = await sine("audio-temp.mp3", 2, [
		"-c:a",
		"aac",
		"-movflags",
		"frag_keyframe+empty_moov",
		"-f",
		"mp4",
	]);
	long = await sine("long.mp3", 420, ["-b:a", "32k"]);
});

afterAll(() => fs.rm(folder, { recursive: true, force: true }));

const memoryStore = () => {
	const objects = new Map<string, string>();
	const store: ResultStore = {
		read: async (name) => objects.get(name) ?? null,
		write: async (name, body) => {
			objects.set(name, body);
		},
		remove: async (name) => {
			objects.delete(name);
		},
	};
	return { objects, store };
};

const said = (...words: [string, number, number][]): TranscriptResult => ({
	language: "zh",
	model: "large-v3",
	durationSeconds: words.at(-1)?.[2] ?? 0,
	words: words.map(([text, start, end]) => ({
		text,
		start,
		end,
		confidence: null,
		speaker: "A",
	})),
});

const everyTenSeconds = (duration: number) =>
	said(
		...Array.from(
			{ length: Math.floor(duration / 10) },
			(_, index): [string, number, number] => [
				"字",
				index * 10 + 1,
				index * 10 + 2,
			],
		),
	);

describe("transcodeForTranscription", () => {
	it("reads a fragmented MP4 named .mp3 and writes 16 kHz mono", async () => {
		const audio = await transcodeForTranscription(short);
		expect(audio.durationSeconds).toBeGreaterThan(1.9);
		expect(audio.durationSeconds).toBeLessThan(2.2);
		const { stderr } = await run(getFfmpegPath(), [
			"-i",
			audio.filePath,
			"-f",
			"null",
			"-",
		]);
		expect(stderr).toMatch(/Audio: mp3.*16000 Hz, mono.*64 kb\/s/);
		await fs.rm(audio.filePath);
	});

	it("fails on a file without audio and leaves nothing behind", async () => {
		const path = join(folder, "broken.mp3");
		await fs.writeFile(path, "not audio");
		await expect(transcodeForTranscription(path)).rejects.toThrow(
			/Audio conversion failed/,
		);
	});
});

describe("maxChunkSeconds", () => {
	it("fits the upload limit at the file's own bitrate", () => {
		const seconds = 4 * 3600;
		const value = maxChunkSeconds(config, seconds * 8000, seconds);
		expect(Math.abs(value - 3112)).toBeLessThanOrEqual(5);
	});

	it("follows the length limit when that is shorter", () => {
		expect(
			maxChunkSeconds({ ...config, maxChunkMinutes: 10 }, 28_800_000, 3600),
		).toBe(600);
	});
});

describe("runCustomTranscription", () => {
	const start = (
		store: ResultStore,
		transcribe: (
			audio: Uint8Array,
			seconds: number,
		) => Promise<TranscriptResult>,
		overrides: { config?: TranscriptionServiceConfig; audioPath?: string } = {},
	) =>
		runCustomTranscription({
			config: overrides.config ?? config,
			audioPath: overrides.audioPath ?? short,
			fingerprint: "abc",
			store,
			transcribe,
		});

	const temporaryFiles = async () =>
		(await fs.readdir(tmpdir())).filter((name) =>
			name.startsWith("transcription-"),
		);

	it("sends a short recording whole, once, and keeps the result", async () => {
		const { objects, store } = memoryStore();
		const before = await temporaryFiles();
		const transcribe = vi.fn(async () => said(["你好", 0, 1]));
		const result = await start(store, transcribe);

		expect(result.words.map((word) => word.text)).toEqual(["你好"]);
		expect(transcribe).toHaveBeenCalledTimes(1);
		expect([...objects.keys()]).toEqual(["custom-abc.json"]);
		expect(await temporaryFiles()).toEqual(before);

		expect(await start(store, transcribe)).toEqual(result);
		expect(transcribe).toHaveBeenCalledTimes(1);
	});

	it("joins a long recording on one timeline, three requests at a time", async () => {
		const { objects, store } = memoryStore();
		const full = Promise.withResolvers<void>();
		let active = 0;
		let most = 0;
		const lengths: number[] = [];
		const result = await start(
			store,
			async (_, seconds) => {
				active++;
				most = Math.max(most, active);
				lengths.push(seconds);
				if (active === 3) full.resolve();
				await full.promise;
				active--;
				return everyTenSeconds(seconds);
			},
			{ config: inChunks, audioPath: long },
		);

		expect(lengths.length).toBeGreaterThanOrEqual(3);
		expect(Math.max(...lengths)).toBeLessThanOrEqual(180);
		expect(most).toBe(3);
		const starts = result.words.map((word) => word.start);
		expect(starts).toEqual([...starts].sort((a, b) => a - b));
		expect(starts.length).toBeGreaterThanOrEqual(40);
		expect(result.words.at(-1)?.end).toBeLessThanOrEqual(420.5);
		expect(new Set(result.words.map((word) => word.speaker))).toEqual(
			new Set(["A"]),
		);
		expect(result.language).toBe("zh");
		expect(result.model).toBe("large-v3");
		expect(objects.size).toBe(1);
		expect(objects.has("custom-abc.json")).toBe(true);
	});

	it("does not repeat finished parts after a failure", async () => {
		const { objects, store } = memoryStore();
		const before = await temporaryFiles();
		let calls = 0;
		await expect(
			start(
				store,
				async (_, seconds) => {
					calls++;
					if (calls === 2) throw new Error("busy");
					return everyTenSeconds(seconds);
				},
				{ config: inChunks, audioPath: long },
			),
		).rejects.toThrow("busy");
		expect(await temporaryFiles()).toEqual(before);
		const finished = objects.size;
		expect(finished).toBeGreaterThan(0);

		const total = calls;
		const again = vi.fn(async (_: Uint8Array, seconds: number) =>
			everyTenSeconds(seconds),
		);
		await start(store, again, { config: inChunks, audioPath: long });
		expect(again).toHaveBeenCalledTimes(total - finished);
		expect([...objects.keys()]).toEqual(["custom-abc.json"]);
	});

	it("takes a silent part as empty, and only a silent recording as silent", async () => {
		let calls = 0;
		const result = await start(
			memoryStore().store,
			async () => {
				if (calls++ === 0) return said(["你好", 60, 61]);
				throw new NoSpokenAudioError();
			},
			{ config: inChunks, audioPath: long },
		);
		expect(result.words).toHaveLength(1);

		await expect(
			start(
				memoryStore().store,
				async () => {
					throw new NoSpokenAudioError();
				},
				{ config: inChunks, audioPath: long },
			),
		).rejects.toBeInstanceOf(NoSpokenAudioError);
	});

	it("measures the recording itself instead of trusting the service", async () => {
		const result = await start(memoryStore().store, async () => ({
			...said(["你好", 0, 1]),
			durationSeconds: 0.5,
		}));
		expect(result.durationSeconds).toBeGreaterThan(1.9);
	});

	it("leaves the caller's file alone", () => {
		expect([short, long].every(existsSync)).toBe(true);
	});
});
