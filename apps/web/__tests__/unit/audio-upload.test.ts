import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import ffmpegPath from "ffmpeg-static";
import { describe, expect, it } from "vitest";
import {
	getSupportedAudioExtension,
	isSupportedMediaFile,
} from "@/app/(org)/dashboard/import/media-file-types";
import { wrapAudioFile } from "@/lib/audio-only-upload";
import {
	audioContentType,
	audioUploadExtension,
	isAudioUploadKey,
	secondAudioKey,
	wrappedAudioKey,
} from "@/lib/audio-upload-types";

describe("audio upload types", () => {
	it("recognizes audio by extension, then by content type", () => {
		expect(audioUploadExtension("memo.M4A", "")).toBe("m4a");
		expect(audioUploadExtension("clip", "audio/mpeg")).toBe("mp3");
		expect(audioUploadExtension("talk.opus", "audio/ogg")).toBe("opus");
		expect(audioUploadExtension("video.mp4", "video/mp4")).toBeNull();
		expect(audioContentType("ogg")).toBe("audio/ogg");
	});

	it("tells audio uploads apart by key and names their MP4", () => {
		expect(isAudioUploadKey("u/v/raw-upload.mp3")).toBe(true);
		expect(isAudioUploadKey("u/v/raw-upload.mp4")).toBe(false);
		expect(wrappedAudioKey("u/v/raw-upload.ogg")).toBe("u/v/raw-upload.mp4");
		expect(secondAudioKey("u/v/raw-upload.ogg", "ogg")).toBe(
			"u/v/raw-upload-second.ogg",
		);
	});

	it("lets the import page take audio but not audio-labelled video", () => {
		expect(
			getSupportedAudioExtension({ name: "a.mp3", type: "audio/mpeg" }),
		).toBe("mp3");
		expect(
			getSupportedAudioExtension({ name: "a.mp4", type: "video/mp4" }),
		).toBeNull();
		expect(isSupportedMediaFile({ name: "a.wav", type: "audio/wav" })).toBe(
			true,
		);
	});
});

const silentWav = (seconds: number) => {
	const rate = 16_000;
	const data = Buffer.alloc(seconds * rate * 2);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVEfmt ", 8, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(rate, 24);
	header.writeUInt32LE(rate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(data.length, 40);
	return new Uint8Array(Buffer.concat([header, data]));
};

describe("wrapAudioFile", () => {
	it.skipIf(!ffmpegPath || !existsSync(ffmpegPath))(
		"puts audio over a black picture in an MP4",
		async () => {
			const mp4 = await wrapAudioFile(silentWav(3));
			expect(mp4.subarray(4, 8).toString("ascii")).toBe("ftyp");

			const dir = mkdtempSync(join(tmpdir(), "audio-upload-test-"));
			const file = join(dir, "out.mp4");
			writeFileSync(file, mp4);
			const probe = spawnSync(ffmpegPath as string, [
				"-i",
				file,
			]).stderr.toString();
			rmSync(dir, { recursive: true, force: true });
			expect(probe).toMatch(/Video: h264/);
			expect(probe).toMatch(/Audio: aac/);
			// The 1 fps picture may run one frame past the audio.
			expect(probe).toMatch(/Duration: 00:00:0[234]/);
		},
	);

	it.skipIf(!ffmpegPath || !existsSync(ffmpegPath))(
		"mixes two files and runs as long as the longer one",
		async () => {
			const mp4 = await wrapAudioFile(silentWav(2), silentWav(4));
			const dir = mkdtempSync(join(tmpdir(), "audio-upload-test-"));
			const file = join(dir, "out.mp4");
			writeFileSync(file, mp4);
			const probe = spawnSync(ffmpegPath as string, [
				"-i",
				file,
			]).stderr.toString();
			rmSync(dir, { recursive: true, force: true });
			expect(probe).toMatch(/Audio: aac/);
			expect(probe).toMatch(/Duration: 00:00:0[456]/);
		},
	);
});
