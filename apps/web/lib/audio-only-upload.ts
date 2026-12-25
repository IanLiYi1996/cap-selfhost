import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ffmpegChildEnv, getFfmpegPath } from "@/lib/audio-extract";

/**
 * Audio files (meeting recordings from the desktop app, imported voice
 * memos) become ordinary Caps: before processing, the audio is wrapped in an
 * MP4 with a black picture, so playback, thumbnails, transcription and
 * summaries all take the path video uploads take.
 */

const AUDIO_INPUT_FORMATS = "ogg,flac,mp3,wav,mov,mp4,m4a,3gp,3g2,mj2,aac";

/** With `secondPath`, both files are mixed from their starts (the two
 * sides of a meeting). */
export function audioToVideoArgs(
	inputPath: string,
	outputPath: string,
	secondPath?: string,
) {
	const audioInput = (path: string) => [
		"-protocol_whitelist",
		"file",
		"-format_whitelist",
		AUDIO_INPUT_FORMATS,
		"-i",
		path,
	];
	return [
		"-protocol_whitelist",
		"file",
		"-f",
		"lavfi",
		"-i",
		"color=c=black:s=640x360:r=1",
		...audioInput(inputPath),
		...(secondPath
			? [
					...audioInput(secondPath),
					"-filter_complex",
					"[1:a:0][2:a:0]amix=inputs=2:duration=longest:normalize=0[mixed]",
					"-map",
					"0:v",
					"-map",
					"[mixed]",
				]
			: ["-map", "0:v", "-map", "1:a:0"]),
		"-c:v",
		"libx264",
		"-preset",
		"ultrafast",
		"-tune",
		"stillimage",
		"-pix_fmt",
		"yuv420p",
		"-c:a",
		"aac",
		"-b:a",
		"64k",
		"-ac",
		"1",
		"-shortest",
		// Without these the 1 fps picture runs on up to 16 s past the audio.
		"-fflags",
		"+shortest",
		"-max_interleave_delta",
		"100M",
		"-movflags",
		"+faststart",
		"-f",
		"mp4",
		"-y",
		outputPath,
	];
}

function audioToVideo(
	inputPath: string,
	outputPath: string,
	secondPath?: string,
): Promise<void> {
	return new Promise((resolve, reject) => {
		const proc = spawn(
			/*turbopackIgnore: true*/ getFfmpegPath(),
			audioToVideoArgs(inputPath, outputPath, secondPath),
			{ stdio: ["ignore", "ignore", "pipe"], env: ffmpegChildEnv() },
		);
		let stderr = "";
		proc.stderr?.on("data", (data: Buffer) => {
			stderr = (stderr + data.toString()).slice(-4000);
		});
		proc.on("error", (error) =>
			reject(new Error(`Audio wrap failed: ${error.message}`)),
		);
		proc.on("close", (code) => {
			if (code === 0) resolve();
			else reject(new Error(`Audio wrap failed with code ${code}: ${stderr}`));
		});
	});
}

/** An audio file's bytes (or two mixed) as an MP4 over a black picture. */
export async function wrapAudioFile(
	audio: Uint8Array,
	second?: Uint8Array,
): Promise<Buffer> {
	const input = join(tmpdir(), `audio-upload-${randomUUID()}`);
	const secondInput = `${input}-second`;
	const output = `${input}.mp4`;
	try {
		await fs.writeFile(input, audio);
		if (second) await fs.writeFile(secondInput, second);
		await audioToVideo(input, output, second ? secondInput : undefined);
		return await fs.readFile(output);
	} finally {
		await fs.rm(input, { force: true });
		await fs.rm(secondInput, { force: true });
		await fs.rm(output, { force: true });
	}
}
