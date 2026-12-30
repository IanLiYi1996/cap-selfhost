import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import ffmpegStaticPath from "ffmpeg-static";

let cachedFfmpegPath: string | null = null;

function getPathCandidates(): string[] {
	return (process.env.PATH ?? "")
		.split(delimiter)
		.filter(Boolean)
		.map((segment) => join(segment, "ffmpeg"));
}

export function getFfmpegPath(): string {
	if (cachedFfmpegPath) {
		return cachedFfmpegPath;
	}

	const candidatePaths = [
		ffmpegStaticPath,
		resolve(process.cwd(), "node_modules/ffmpeg-static/ffmpeg"),
		"/var/task/node_modules/ffmpeg-static/ffmpeg",
		process.env.FFMPEG_PATH,
		"/opt/homebrew/bin/ffmpeg",
		"/usr/local/bin/ffmpeg",
		"/usr/bin/ffmpeg",
		...getPathCandidates(),
	].filter(Boolean) as string[];

	for (const path of candidatePaths) {
		if (existsSync(path)) {
			cachedFfmpegPath = path;
			return path;
		}
	}

	throw new Error(
		`FFmpeg binary not found. Tried paths: ${candidatePaths.join(", ")}`,
	);
}

// Inputs may come from user storage, so FFmpeg only gets network access to them, only media container formats
// (no playlists, manifests or concat lists that name further resources), and none of this process's secrets.
const REMOTE_INPUT_FORMATS = [
	"mov,mp4,m4a,3gp,3g2,mj2",
	"matroska,webm",
	"mpegts",
	"avi",
	"flv",
	"ogg",
	"wav",
	"w64",
	"mp3",
	"aac",
	"flac",
	"caf",
	"aiff",
	"asf",
	"mpeg",
].join(",");

export const REMOTE_INPUT_ARGS = [
	"-protocol_whitelist",
	"http,https,tcp,tls",
	"-format_whitelist",
	REMOTE_INPUT_FORMATS,
];

export function ffmpegChildEnv(): NodeJS.ProcessEnv {
	return { NODE_ENV: process.env.NODE_ENV, PATH: process.env.PATH ?? "" };
}

export interface AudioExtractionResult {
	filePath: string;
	mimeType: string;
	cleanup: () => Promise<void>;
}

export interface AudioExtractionLimits {
	maxDurationSeconds?: number;
	maxBytes?: number;
}

export function audioExtractionArgs(
	videoUrl: string,
	outputPath: string,
	limits: AudioExtractionLimits = {},
) {
	return [
		...REMOTE_INPUT_ARGS,
		"-i",
		videoUrl,
		"-vn",
		"-acodec",
		"libmp3lame",
		"-b:a",
		"128k",
		...(limits.maxDurationSeconds !== undefined
			? ["-t", String(limits.maxDurationSeconds)]
			: []),
		...(limits.maxBytes !== undefined ? ["-fs", String(limits.maxBytes)] : []),
		"-f",
		"mp3",
		"-y",
		outputPath,
	];
}

export function parseFfmpegDurationSeconds(stderr: string): number | null {
	const match = stderr.match(/Duration:\s*(\d+):(\d{2}):(\d{2}(?:\.\d+)?)/);
	if (!match) return null;
	const seconds =
		Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
	return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

export async function probeMediaDurationSeconds(
	videoUrl: string,
): Promise<number | null> {
	const ffmpeg = getFfmpegPath();
	return new Promise((resolve) => {
		const proc = spawn(
			/*turbopackIgnore: true*/ ffmpeg,
			[...REMOTE_INPUT_ARGS, "-i", videoUrl, "-hide_banner"],
			{ stdio: ["pipe", "pipe", "pipe"], env: ffmpegChildEnv() },
		);
		let stderr = "";
		proc.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});
		proc.on("error", () => resolve(null));
		proc.on("close", () => resolve(parseFfmpegDurationSeconds(stderr)));
	});
}

export async function extractAudioFromUrl(
	videoUrl: string,
	limits: AudioExtractionLimits = {},
): Promise<AudioExtractionResult> {
	const ffmpeg = getFfmpegPath();
	const outputPath = join(tmpdir(), `audio-${randomUUID()}.mp3`);

	const ffmpegArgs = audioExtractionArgs(videoUrl, outputPath, limits);

	return new Promise((resolve, reject) => {
		const proc = spawn(/*turbopackIgnore: true*/ ffmpeg, ffmpegArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env: ffmpegChildEnv(),
		});

		let stderr = "";

		proc.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});

		proc.on("error", (err: Error) => {
			fs.unlink(outputPath).catch(() => {});
			reject(new Error(`Audio extraction failed: ${err.message}`));
		});

		proc.on("close", (code: number | null) => {
			if (code === 0) {
				resolve({
					filePath: outputPath,
					mimeType: "audio/mpeg",
					cleanup: async () => {
						try {
							await fs.unlink(outputPath);
						} catch {}
					},
				});
			} else {
				fs.unlink(outputPath).catch(() => {});
				reject(
					new Error(`Audio extraction failed with code ${code}: ${stderr}`),
				);
			}
		});
	});
}

export async function extractAudioToBuffer(videoUrl: string): Promise<Buffer> {
	const ffmpeg = getFfmpegPath();
	const ffmpegArgs = [
		...REMOTE_INPUT_ARGS,
		"-i",
		videoUrl,
		"-vn",
		"-acodec",
		"libmp3lame",
		"-b:a",
		"128k",
		"-f",
		"mp3",
		"-pipe:1",
	];

	return new Promise((resolve, reject) => {
		const proc = spawn(/*turbopackIgnore: true*/ ffmpeg, ffmpegArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env: ffmpegChildEnv(),
		});

		const chunks: Buffer[] = [];
		let stderr = "";

		proc.stdout?.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});

		proc.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});

		proc.on("error", (err: Error) => {
			reject(new Error(`Audio extraction failed: ${err.message}`));
		});

		proc.on("close", (code: number | null) => {
			if (code === 0) {
				resolve(Buffer.concat(chunks));
			} else {
				reject(
					new Error(`Audio extraction failed with code ${code}: ${stderr}`),
				);
			}
		});
	});
}

/**
 * What custom transcription services are sent: 16 kHz mono MP3 at 64 kbps.
 * The input is a local copy because the static FFmpeg cannot open S3 URLs in
 * the container, and its format is detected because segment audio is stored
 * as MP4 under an .mp3 name.
 */
export async function transcodeForTranscription(
	inputPath: string,
): Promise<{ filePath: string; durationSeconds: number }> {
	const filePath = join(tmpdir(), `transcription-${randomUUID()}.mp3`);
	const run = (args: string[]) =>
		new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
			const proc = spawn(
				/*turbopackIgnore: true*/ getFfmpegPath(),
				["-hide_banner", "-nostats", "-protocol_whitelist", "file", ...args],
				{ stdio: ["ignore", "ignore", "pipe"], env: ffmpegChildEnv() },
			);
			let stderr = "";
			proc.stderr?.on("data", (data: Buffer) => {
				stderr = (stderr + data.toString()).slice(-4000);
			});
			proc.on("error", reject);
			proc.on("close", (code) => resolve({ code, stderr }));
		});

	try {
		const converted = await run([
			"-format_whitelist",
			REMOTE_INPUT_FORMATS,
			"-i",
			inputPath,
			"-vn",
			"-ac",
			"1",
			"-ar",
			"16000",
			"-b:a",
			"64k",
			"-f",
			"mp3",
			"-y",
			filePath,
		]);
		if (converted.code !== 0) {
			throw new Error(`code ${converted.code}: ${converted.stderr}`);
		}
		const probed = await run(["-f", "mp3", "-i", filePath]);
		const durationSeconds = parseFfmpegDurationSeconds(probed.stderr);
		if (durationSeconds === null) throw new Error("the output has no duration");
		return { filePath, durationSeconds };
	} catch (error) {
		await fs.rm(filePath, { force: true });
		throw new Error(
			`Audio conversion failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

// For an MP3 this process wrote itself. Reading local files sidesteps HTTPS
// in the container's static FFmpeg, which fails to open S3 URLs there.
const LOCAL_MP3_INPUT_ARGS = ["-protocol_whitelist", "file", "-f", "mp3"];

/** A stretch of a local MP3, copied without re-encoding. */
export async function cutMp3(
	filePath: string,
	startSeconds: number,
	durationSeconds: number | null,
): Promise<Buffer> {
	const ffmpeg = getFfmpegPath();
	const ffmpegArgs = [
		...LOCAL_MP3_INPUT_ARGS,
		"-ss",
		String(startSeconds),
		...(durationSeconds === null ? [] : ["-t", String(durationSeconds)]),
		"-i",
		filePath,
		"-c",
		"copy",
		"-f",
		"mp3",
		"pipe:1",
	];

	return new Promise((resolve, reject) => {
		const proc = spawn(/*turbopackIgnore: true*/ ffmpeg, ffmpegArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env: ffmpegChildEnv(),
		});
		const chunks: Buffer[] = [];
		let stderr = "";
		proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		proc.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});
		proc.on("error", (err: Error) =>
			reject(new Error(`Audio cut failed: ${err.message}`)),
		);
		proc.on("close", (code: number | null) => {
			if (code === 0) resolve(Buffer.concat(chunks));
			else reject(new Error(`Audio cut failed with code ${code}: ${stderr}`));
		});
	});
}

const SAMPLE_RATE = 16_000;

function decodeMp3Pcm(
	filePath: string,
	startSeconds: number,
	durationSeconds: number,
): Promise<Buffer> {
	const ffmpeg = getFfmpegPath();
	const ffmpegArgs = [
		...LOCAL_MP3_INPUT_ARGS,
		"-ss",
		String(startSeconds),
		"-t",
		String(durationSeconds),
		"-i",
		filePath,
		"-ac",
		"1",
		"-ar",
		String(SAMPLE_RATE),
		"-f",
		"s16le",
		"pipe:1",
	];
	return new Promise((resolve, reject) => {
		const proc = spawn(/*turbopackIgnore: true*/ ffmpeg, ffmpegArgs, {
			stdio: ["ignore", "pipe", "pipe"],
			env: ffmpegChildEnv(),
		});
		const chunks: Buffer[] = [];
		let stderr = "";
		proc.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
		proc.stderr?.on("data", (data: Buffer) => {
			stderr = (stderr + data.toString()).slice(-2000);
		});
		proc.on("error", (err: Error) =>
			reject(new Error(`Audio decode failed: ${err.message}`)),
		);
		proc.on("close", (code: number | null) => {
			if (code === 0) resolve(Buffer.concat(chunks));
			else
				reject(new Error(`Audio decode failed with code ${code}: ${stderr}`));
		});
	});
}

/**
 * Stretches of a local MP3 played back to back as one 16 kHz mono WAV, each
 * padded to exactly its duration and followed by `gapSeconds` of silence.
 */
export async function mp3StretchesToWav(
	filePath: string,
	stretches: { startSeconds: number; durationSeconds: number }[],
	gapSeconds: number,
): Promise<Buffer> {
	const bytesFor = (seconds: number) => Math.round(seconds * SAMPLE_RATE) * 2;
	const parts: Buffer[] = [];
	for (const stretch of stretches) {
		const pcm = await decodeMp3Pcm(
			filePath,
			stretch.startSeconds,
			stretch.durationSeconds,
		);
		const exact = Buffer.alloc(bytesFor(stretch.durationSeconds));
		pcm.copy(exact, 0, 0, Math.min(pcm.length, exact.length));
		parts.push(exact, Buffer.alloc(bytesFor(gapSeconds)));
	}
	const data = Buffer.concat(parts);
	const header = Buffer.alloc(44);
	header.write("RIFF", 0, "ascii");
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVE", 8, "ascii");
	header.write("fmt ", 12, "ascii");
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(SAMPLE_RATE, 24);
	header.writeUInt32LE(SAMPLE_RATE * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36, "ascii");
	header.writeUInt32LE(data.length, 40);
	return Buffer.concat([header, data]);
}

export async function convertWavToMp3(wavBuffer: Buffer): Promise<Buffer> {
	const ffmpeg = getFfmpegPath();
	const ffmpegArgs = [
		"-protocol_whitelist",
		"pipe",
		"-i",
		"pipe:0",
		"-acodec",
		"libmp3lame",
		"-b:a",
		"128k",
		"-f",
		"mp3",
		"-pipe:1",
	];

	return new Promise((resolve, reject) => {
		const proc = spawn(/*turbopackIgnore: true*/ ffmpeg, ffmpegArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env: ffmpegChildEnv(),
		});

		const chunks: Buffer[] = [];
		let stderr = "";

		proc.stdout?.on("data", (chunk: Buffer) => {
			chunks.push(chunk);
		});

		proc.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});

		proc.on("error", (err: Error) => {
			reject(new Error(`WAV to MP3 conversion failed: ${err.message}`));
		});

		proc.on("close", (code: number | null) => {
			if (code === 0) {
				resolve(Buffer.concat(chunks));
			} else {
				reject(
					new Error(
						`WAV to MP3 conversion failed with code ${code}: ${stderr}`,
					),
				);
			}
		});

		proc.stdin?.write(wavBuffer);
		proc.stdin?.end();
	});
}

export async function checkHasAudioTrack(videoUrl: string): Promise<boolean> {
	let ffmpeg: string;
	try {
		ffmpeg = getFfmpegPath();
	} catch (err) {
		console.error(
			`[checkHasAudioTrack] ffmpeg binary not found, cannot check audio track:`,
			err,
		);
		throw new Error("ffmpeg binary not available — cannot check audio track");
	}
	const ffmpegArgs = [...REMOTE_INPUT_ARGS, "-i", videoUrl, "-hide_banner"];

	return new Promise((resolve, reject) => {
		const proc = spawn(/*turbopackIgnore: true*/ ffmpeg, ffmpegArgs, {
			stdio: ["pipe", "pipe", "pipe"],
			env: ffmpegChildEnv(),
		});

		let stderr = "";

		proc.stderr?.on("data", (data: Buffer) => {
			stderr += data.toString();
		});

		proc.on("error", (err) => {
			console.error(`[checkHasAudioTrack] ffmpeg process error:`, err);
			reject(new Error(`ffmpeg process error: ${err.message}`));
		});

		proc.on("close", () => {
			const hasVideo = /Stream #\d+:\d+.*Video:/.test(stderr);
			const hasAudio = /Stream #\d+:\d+.*Audio:/.test(stderr);

			if (!hasVideo) {
				console.error(
					`[checkHasAudioTrack] No video stream found — ffmpeg may not be able to read the file. stderr: ${stderr.substring(0, 500)}`,
				);
				reject(
					new Error(`ffmpeg could not read video file: no streams detected`),
				);
				return;
			}

			console.log(
				`[checkHasAudioTrack] Result: hasVideo=${hasVideo}, hasAudio=${hasAudio}`,
			);
			resolve(hasAudio);
		});
	});
}
