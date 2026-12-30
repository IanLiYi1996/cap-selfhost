import { promises as fs } from "node:fs";
import { cutMp3, transcodeForTranscription } from "@/lib/audio-extract";
import {
	alignTimedChunks,
	CHUNK_CONCURRENCY,
	mapLimited,
	planTranscribeChunks,
} from "@/lib/transcription/chunks";
import {
	letterSpeakers,
	NoSpokenAudioError,
} from "@/lib/transcription/normalize";
import type { TranscriptionServiceConfig } from "@/lib/transcription/service-config";
import type { TranscriptResult } from "@/lib/transcription/words";

const CHUNK_OVERLAP_SECONDS = 60;
const UPLOAD_MARGIN = 0.95;

export type ResultStore = {
	read: (name: string) => Promise<string | null>;
	write: (name: string, body: string) => Promise<void>;
	remove: (name: string) => Promise<void>;
};

export function maxChunkSeconds(
	config: TranscriptionServiceConfig,
	bytes: number,
	durationSeconds: number,
): number {
	const uploadBytes = config.maxUploadMb * 1024 * 1024 * UPLOAD_MARGIN;
	const byUpload = Math.floor((uploadBytes * durationSeconds) / bytes);
	return config.maxChunkMinutes === null
		? byUpload
		: Math.min(byUpload, config.maxChunkMinutes * 60);
}

const finalName = (fingerprint: string) => `custom-${fingerprint}.json`;
const partName = (fingerprint: string, index: number) =>
	`custom-${fingerprint}-${index}.json`;

/**
 * Transcribes a local recording, in overlapping parts when it is over the
 * service's limits. Finished parts are stored, so a retry does not pay for
 * them again.
 */
export async function runCustomTranscription(params: {
	config: TranscriptionServiceConfig;
	audioPath: string;
	fingerprint: string;
	store: ResultStore;
	transcribe: (
		audio: Uint8Array,
		durationSeconds: number,
	) => Promise<TranscriptResult>;
}): Promise<TranscriptResult> {
	const { config, fingerprint, store } = params;
	const stored = await store.read(finalName(fingerprint));
	if (stored) return JSON.parse(stored) as TranscriptResult;

	const { filePath, durationSeconds } = await transcodeForTranscription(
		params.audioPath,
	);
	try {
		const { size } = await fs.stat(filePath);
		const chunks = planTranscribeChunks(
			durationSeconds,
			maxChunkSeconds(config, size, durationSeconds),
			CHUNK_OVERLAP_SECONDS,
		);

		let result: TranscriptResult;
		if (chunks.length === 1) {
			result = {
				...(await params.transcribe(
					await fs.readFile(filePath),
					durationSeconds,
				)),
				durationSeconds,
			};
		} else {
			let failure: { error: unknown } | undefined;
			const parts = await mapLimited(
				chunks,
				CHUNK_CONCURRENCY,
				async (chunk, index): Promise<TranscriptResult | null> => {
					// Requests already under way finish and are stored; no new one starts.
					if (failure) return null;
					try {
						const name = partName(fingerprint, index);
						const done = await store.read(name);
						if (done) return JSON.parse(done) as TranscriptResult;
						const seconds =
							chunk.durationSeconds ?? durationSeconds - chunk.startSeconds;
						const part = await params
							.transcribe(
								await cutMp3(
									filePath,
									chunk.startSeconds,
									chunk.durationSeconds,
								),
								seconds,
							)
							.catch((error: unknown): TranscriptResult => {
								if (!(error instanceof NoSpokenAudioError)) throw error;
								return {
									language: null,
									model: config.model,
									durationSeconds: seconds,
									words: [],
								};
							});
						await store.write(name, JSON.stringify(part));
						return part;
					} catch (error) {
						failure ??= { error };
						return null;
					}
				},
			);
			if (failure) throw failure.error;

			const aligned = alignTimedChunks(
				parts.map((part, index) => {
					const startSeconds = chunks[index]?.startSeconds ?? 0;
					return {
						startSeconds,
						languageCode: part?.language ?? null,
						items: (part?.words ?? []).map((word) => ({
							content: word.text,
							start: startSeconds + word.start,
							end: startSeconds + word.end,
							punctuation: false,
							speaker: word.speaker ?? null,
						})),
					};
				}),
				CHUNK_OVERLAP_SECONDS,
			);
			if (aligned.items.length === 0) throw new NoSpokenAudioError();
			result = {
				language: aligned.languageCode,
				model: config.model,
				durationSeconds,
				words: letterSpeakers(
					aligned.items.map((item) => ({
						text: item.content,
						start: item.start,
						end: item.end,
						confidence: null,
						speaker: item.speaker,
					})),
				),
			};
		}

		await store.write(finalName(fingerprint), JSON.stringify(result));
		if (chunks.length > 1) {
			await Promise.all(
				chunks.map((_, index) =>
					store.remove(partName(fingerprint, index)).catch(() => {}),
				),
			);
		}
		return result;
	} finally {
		await fs.rm(filePath, { force: true });
	}
}
