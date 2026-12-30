import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { db } from "@cap/database";
import {
	organizations,
	users,
	videoEdits,
	videos,
	videoUploads,
} from "@cap/database/schema";
import type { VideoEditSpec, VideoMetadata } from "@cap/database/types";
import { serverEnv } from "@cap/env";
import { Storage } from "@cap/web-backend/src/Storage/index";
import {
	type AiGenerationLanguage,
	parseAiGenerationLanguage,
	type User,
	Video,
} from "@cap/web-domain";
import { and, count, eq, gte, isNull, lt, or, sql } from "drizzle-orm";
import { Either, Option, Schema } from "effect";
import { FatalError, RetryableError, sleep } from "workflow";
import { start } from "workflow/api";
import { isAiGenerationEnabledForUser } from "@/lib/ai-generation-entitlement";
import {
	createAssemblyAIClient,
	getAssemblyAITranscriptionOptions,
} from "@/lib/assemblyai";
import {
	ENHANCED_AUDIO_CONTENT_TYPE,
	ENHANCED_AUDIO_EXTENSION,
	enhanceAudioFromUrl,
} from "@/lib/audio-enhance";
import {
	checkHasAudioTrack,
	cutMp3,
	extractAudioFromUrl,
	mp3StretchesToWav,
	transcodeForTranscription,
} from "@/lib/audio-extract";
import {
	isAwsTranscribeConfigured,
	runTranscribeJob,
	type TranscribePurpose,
	transcribeJobName,
	transcribeOutputKey,
} from "@/lib/aws-transcribe";
import { SAMPLE_GAP_SECONDS } from "@/lib/aws-transcribe-sync";
import {
	createEditTranscript,
	editTranscriptWordsToCaptionVtt,
	getEditTranscriptBackfillStatus,
	getEditTranscriptObjectKey,
	serializeEditTranscript,
} from "@/lib/edit-transcript";
import { encryptEditTranscriptObject } from "@/lib/edit-transcript-storage";
import { startAiGeneration } from "@/lib/generate-ai";
import {
	IMPORT_TRANSCRIPTION_LIMIT,
	IMPORT_TRANSCRIPTION_MAX_WAIT_MS,
	IMPORT_TRANSCRIPTION_SETTLE_SECONDS,
	importTranscriptionWaitSeconds,
} from "@/lib/import-transcription-queue";
import { queueKnowledgeIndex } from "@/lib/knowledge/queue";
import { getLiveTranscriptObjectKey } from "@/lib/live-transcribe-core";
import {
	checkHasAudioTrackViaMediaServer,
	extractAudioViaMediaServer,
	isMediaServerConfigured,
	probeVideoViaMediaServer,
} from "@/lib/media-client";
import { isMediaProcessingSuspended } from "@/lib/media-processing-policy";
import { planSegmentsAudioExtraction } from "@/lib/segments-audio";
import { downloadConcatenatedSegments } from "@/lib/segments-audio-download";
import { queueSpeakerSuggestions } from "@/lib/speakers/queue";
import { clearSpeakers } from "@/lib/speakers/store";
import { deleteTranslations } from "@/lib/speakers/transcript";
import { fetchStorageUrl } from "@/lib/storage-fetch";
import {
	correctionRules,
	organizationGlossary,
	readyVocabularies,
} from "@/lib/transcribe-vocabulary-store";
import { applyCorrections } from "@/lib/transcript-corrections";
import { fixMisheardWords } from "@/lib/transcript-word-fixes";
import { isTranscriptionConfigured } from "@/lib/transcription/configured";
import {
	type ResultStore,
	runCustomTranscription,
} from "@/lib/transcription/custom-run";
import { configFingerprint } from "@/lib/transcription/fingerprint";
import {
	joinCharacters,
	NoSpokenAudioError,
} from "@/lib/transcription/normalize";
import { transcribeWithOpenAIService } from "@/lib/transcription/openai-service";
import {
	type TranscriptionServiceConfig,
	type VoiceGatewayMode,
	vocabularyPrompt,
} from "@/lib/transcription/service-config";
import { TranscriptionServiceError } from "@/lib/transcription/service-http";
import {
	activeService,
	readServiceKey,
	ServiceChangedError,
} from "@/lib/transcription/service-store";
import type { VoiceGatewayState } from "@/lib/transcription/voice-gateway";
import {
	checkVoiceGatewayRun,
	finishVoiceGatewayRun,
	startVoiceGatewayRun,
} from "@/lib/transcription/voice-gateway-run";
import {
	type TranscriptResult,
	type TranscriptWord,
	transcriptResultToEditResult,
} from "@/lib/transcription/words";
import {
	ensureVisualTimeline,
	type VisualTimelineState,
} from "@/lib/video-qa/timeline";
import { decodeStorageVideo } from "@/lib/video-storage";
import { runWorkflowPromise } from "@/lib/workflow-runtime";

interface TranscribeWorkflowPayload {
	videoId: string;
	userId: string;
	aiGenerationEnabled: boolean;
	/**
	 * The recording's segments are fully uploaded but the mux into result.mp4
	 * has not finished; transcribe directly from the segment audio and defer
	 * back to the normal post-mux queue if that isn't possible.
	 */
	earlyFromSegments?: boolean;
	/**
	 * Imports are transcribed on their first view, and a whole library can be
	 * opened at once, so each one waits behind its workspace's earlier ones.
	 */
	queuedAt?: string;
}

interface VideoData {
	video: typeof videos.$inferSelect;
	transcriptionDisabled: boolean;
	aiGenerationLanguage: AiGenerationLanguage;
}

interface BackfillEditTranscriptPayload {
	videoId: string;
	userId: string;
	requestId: string;
}

const EDIT_TRANSCRIPT_TEMP_AUDIO_FILENAME = "audio-edit-transcript-v3-temp.mp3";
// "audio-temp.mp3" also appears as a default parameter value in three function
// signatures below; those defaults are intentionally left as literals to keep
// this high-conflict file's diff thin against upstream.
const TEMP_AUDIO_FILENAME = "audio-temp.mp3";

interface TranscriptionArtifacts {
	vtt: string;
	editTranscript: string;
}

export async function transcribeVideoWorkflow(
	payload: TranscribeWorkflowPayload,
) {
	"use workflow";

	const { videoId, queuedAt } = payload;
	let { userId, aiGenerationEnabled } = payload;

	let videoData: VideoData;
	try {
		if (queuedAt && !(await waitForImportTurn(videoId, queuedAt))) {
			return { success: true, message: "Transcription is no longer queued" };
		}
		videoData = await validateVideo(videoId);
		if (queuedAt) {
			// The video can change hands, or its owner be suspended, during the wait.
			userId = videoData.video.ownerId;
			const owner = await readOwnerAccess(userId);
			if (owner.suspended) {
				await releaseTranscription(videoId);
				return {
					success: false,
					message: "Transcription is unavailable for this account",
				};
			}
			aiGenerationEnabled &&= owner.aiGenerationEnabled;
		}
	} catch (error) {
		await markError(videoId);
		throw error;
	}

	if (videoData.transcriptionDisabled) {
		await markSkipped(videoId);
		return { success: true, message: "Transcription disabled - skipped" };
	}

	try {
		let audioUrl: string | null;
		let videoDurationMs = Math.max(0, (videoData.video.duration ?? 0) * 1000);

		if (payload.earlyFromSegments) {
			const segments = await extractAudioFromSegmentsStep(
				videoId,
				userId,
				videoData.video,
			);

			if (segments.status === "no-audio") {
				await markNoAudio(videoId);
				return {
					success: true,
					message: "Video has no audio track - skipped transcription",
				};
			}

			if (segments.status !== "ok" || !segments.audioUrl) {
				// The early path must never end worse than today's timing: clean up
				// while we still hold the claim, release it, then explicitly re-offer
				// the video to the normal path — the post-mux queue may have already
				// run and been rejected by our claim, so we cannot rely on it firing
				// again.
				await cleanupTempAudio(videoId, userId, videoData.video);
				await releaseTranscription(videoId);
				await requeueAfterEarlyDefer(videoId, userId, aiGenerationEnabled);
				return {
					success: true,
					message: `Early transcription deferred: ${
						segments.status === "unavailable" ? segments.reason : "no audio URL"
					}`,
				};
			}

			audioUrl = segments.audioUrl;
			if (videoDurationMs <= 0 && (segments.durationMs ?? 0) > 0) {
				videoDurationMs = segments.durationMs ?? 0;
			}
		} else {
			audioUrl = await extractAudio(videoId, userId, videoData.video);
		}

		if (!audioUrl) {
			await markNoAudio(videoId);
			return {
				success: true,
				message: "Video has no audio track - skipped transcription",
			};
		}

		const { backend, service } = await selectTranscriptionBackend(
			videoData.video.orgId,
		);
		const transcription = service
			? await transcribeWithSelectedService(service, {
					userId,
					videoId,
					video: videoData.video,
					audioFilename: TEMP_AUDIO_FILENAME,
					language: videoData.aiGenerationLanguage,
					videoDurationMs,
					purpose: "transcript",
				})
			: backend === "transcribe"
				? await transcribeWithAwsTranscribe(
						userId,
						videoId,
						videoData.video,
						TEMP_AUDIO_FILENAME,
						videoData.aiGenerationLanguage,
						videoDurationMs,
					)
				: await transcribeWithAssemblyAI(
						audioUrl,
						videoData.aiGenerationLanguage,
						videoDurationMs,
					);

		await saveTranscription(videoId, userId, videoData.video, transcription);
	} catch (error) {
		if (
			typeof error === "object" &&
			error !== null &&
			"message" in error &&
			typeof error.message === "string" &&
			error.message.toLowerCase().includes("no spoken audio")
		) {
			await markNoAudio(videoId);
			await cleanupTempAudio(videoId, userId, videoData.video);
			return {
				success: true,
				message: "Video has no spoken audio - skipped transcription",
			};
		}

		await markError(videoId);
		await cleanupTempAudio(videoId, userId, videoData.video);
		throw error;
	}

	await cleanupTempAudio(videoId, userId, videoData.video);

	if (aiGenerationEnabled) {
		await queueAiGeneration(videoId, userId);
		await queueVisualTimeline(videoId);
	}
	await queueKnowledge(videoId);

	return { success: true, message: "Transcription completed successfully" };
}

export async function backfillEditTranscriptWorkflow(
	payload: BackfillEditTranscriptPayload,
) {
	"use workflow";

	const { videoId, userId, requestId } = payload;
	let video: typeof videos.$inferSelect;

	try {
		video = await validateEditTranscriptBackfill(videoId, userId, requestId);
		// Legacy videos only: the transcript must describe the ORIGINAL media, so
		// edited videos are transcribed from their preserved source mp4.
		const videoEdit = await loadVideoEditForBackfill(videoId);
		const audioUrl = await extractAudio(
			videoId,
			userId,
			video,
			EDIT_TRANSCRIPT_TEMP_AUDIO_FILENAME,
			videoEdit?.sourceKey,
		);
		if (!audioUrl) {
			await saveEditTranscriptBackfillError(videoId, requestId, video);
			return { success: false };
		}

		const { backend, service } = await selectTranscriptionBackend(video.orgId);
		const editTranscript = service
			? (
					await transcribeWithSelectedService(service, {
						userId,
						videoId,
						video,
						audioFilename: EDIT_TRANSCRIPT_TEMP_AUDIO_FILENAME,
						language: "auto",
						videoDurationMs:
							(videoEdit
								? videoEdit.editSpec.sourceDuration
								: (video.duration ?? 0)) * 1000,
						purpose: "edit-transcript",
					})
				).editTranscript
			: backend === "transcribe"
				? await transcribeEditTranscriptWithAwsTranscribe(
						userId,
						videoId,
						video,
						EDIT_TRANSCRIPT_TEMP_AUDIO_FILENAME,
						videoEdit
							? videoEdit.editSpec.sourceDuration
							: (video.duration ?? 0),
					)
				: await transcribeEditTranscriptWithAssemblyAI(
						audioUrl,
						videoEdit
							? videoEdit.editSpec.sourceDuration
							: (video.duration ?? 0),
					);
		await saveEditTranscriptBackfill(
			videoId,
			userId,
			requestId,
			video,
			editTranscript,
		);
		await cleanupTempAudio(
			videoId,
			userId,
			video,
			EDIT_TRANSCRIPT_TEMP_AUDIO_FILENAME,
		);
		return { success: true };
	} catch (error) {
		console.error(
			`[transcribe] Editable transcript backfill failed for ${videoId}`,
			error,
		);
		const loadedVideo = await loadVideoForEditTranscriptBackfill(videoId);
		if (loadedVideo?.ownerId === userId) {
			await saveEditTranscriptBackfillError(videoId, requestId, loadedVideo);
			await cleanupTempAudio(
				videoId,
				userId,
				loadedVideo,
				EDIT_TRANSCRIPT_TEMP_AUDIO_FILENAME,
			);
		}
		return { success: false };
	}
}

async function waitForImportTurn(
	videoId: string,
	queuedAt: string,
): Promise<boolean> {
	let waitSeconds = IMPORT_TRANSCRIPTION_SETTLE_SECONDS;
	let waitedMs = 0;

	while (waitedMs < IMPORT_TRANSCRIPTION_MAX_WAIT_MS) {
		await sleep(`${waitSeconds}s`);
		waitedMs += waitSeconds * 1000;
		// A failed check only means asking again: an error here would fail the
		// import for good.
		const place = await readImportPlace(videoId, queuedAt).catch(() => null);
		if (place && !place.queued) return false;
		if (place && place.ahead < IMPORT_TRANSCRIPTION_LIMIT) return true;
		waitSeconds = importTranscriptionWaitSeconds(place?.ahead ?? null);
	}
	return true;
}

async function readImportPlace(
	videoId: string,
	queuedAt: string,
): Promise<{ queued: boolean; ahead: number }> {
	"use step";

	const [video] = await db()
		.select({
			orgId: videos.orgId,
			metadata: videos.metadata,
			transcriptionStatus: videos.transcriptionStatus,
		})
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	// A retry can queue the video again while this run is still asleep.
	const latestQueuedAt = video?.metadata?.transcriptionQueuedAt ?? queuedAt;
	if (
		video?.transcriptionStatus !== "PROCESSING" ||
		latestQueuedAt !== queuedAt
	) {
		return { queued: false, ahead: 0 };
	}

	const otherQueuedAt = sql<string>`JSON_UNQUOTE(JSON_EXTRACT(${videos.metadata}, '$.transcriptionQueuedAt'))`;
	const [row] = await db()
		.select({ ahead: count() })
		.from(videos)
		.where(
			and(
				eq(videos.isScreenshot, false),
				eq(videos.transcriptionStatus, "PROCESSING"),
				eq(videos.orgId, video.orgId),
				gte(
					otherQueuedAt,
					new Date(Date.now() - IMPORT_TRANSCRIPTION_MAX_WAIT_MS).toISOString(),
				),
				or(
					lt(otherQueuedAt, queuedAt),
					and(
						eq(otherQueuedAt, queuedAt),
						lt(videos.id, videoId as Video.VideoId),
					),
				),
			),
		);
	return { queued: true, ahead: row?.ahead ?? 0 };
}

async function readOwnerAccess(
	userId: string,
): Promise<{ suspended: boolean; aiGenerationEnabled: boolean }> {
	"use step";

	const ownerId = userId as User.UserId;
	const [suspended, [owner]] = await Promise.all([
		isMediaProcessingSuspended(ownerId),
		db()
			.select({
				stripeSubscriptionStatus: users.stripeSubscriptionStatus,
				thirdPartyStripeSubscriptionId: users.thirdPartyStripeSubscriptionId,
			})
			.from(users)
			.where(eq(users.id, ownerId)),
	]);
	return {
		suspended,
		aiGenerationEnabled: isAiGenerationEnabledForUser(owner),
	};
}

async function validateVideo(videoId: string): Promise<VideoData> {
	"use step";

	if (!isTranscriptionConfigured()) {
		throw new FatalError("No transcription backend configured");
	}

	const query = await db()
		.select({
			video: videos,
			settings: videos.settings,
			orgSettings: organizations.settings,
		})
		.from(videos)
		.leftJoin(organizations, eq(videos.orgId, organizations.id))
		.where(eq(videos.id, videoId as Video.VideoId));

	if (query.length === 0) {
		throw new FatalError("Video does not exist");
	}

	const result = query[0];
	if (!result?.video) {
		throw new FatalError("Video information is missing");
	}

	const transcriptionDisabled =
		result.video.settings?.disableTranscript ??
		result.orgSettings?.disableTranscript ??
		false;

	await db()
		.update(videos)
		.set({ transcriptionStatus: "PROCESSING" })
		.where(eq(videos.id, videoId as Video.VideoId));

	return {
		video: result.video,
		transcriptionDisabled,
		aiGenerationLanguage: parseAiGenerationLanguage(
			result.orgSettings?.aiGenerationLanguage,
		),
	};
}

async function loadVideoForEditTranscriptBackfill(videoId: string) {
	"use step";

	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	return video ?? null;
}

async function loadVideoEditForBackfill(
	videoId: string,
): Promise<{ sourceKey: string; editSpec: VideoEditSpec } | null> {
	"use step";

	const [edit] = await db()
		.select({
			sourceKey: videoEdits.sourceKey,
			editSpec: videoEdits.editSpec,
		})
		.from(videoEdits)
		.where(eq(videoEdits.videoId, videoId as Video.VideoId));

	return edit ?? null;
}

async function validateEditTranscriptBackfill(
	videoId: string,
	userId: string,
	requestId: string,
) {
	"use step";

	if (!isTranscriptionConfigured()) {
		throw new FatalError("No transcription backend configured");
	}

	const [video] = await db()
		.select()
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));
	if (!video || video.ownerId !== userId) {
		throw new FatalError("Video does not exist");
	}
	if (
		video.transcriptionStatus !== "COMPLETE" ||
		video.isScreenshot ||
		(video.source.type !== "desktopMP4" && video.source.type !== "webMP4") ||
		!video.duration ||
		video.duration <= 0
	) {
		throw new FatalError("Transcript editing is not available");
	}
	const status = getEditTranscriptBackfillStatus(video.metadata);
	if (status?.status !== "processing" || status.requestId !== requestId) {
		throw new FatalError("Transcript request expired");
	}

	return video;
}

/**
 * Every terminal transcription outcome must clear the live-transcription
 * metadata flag, or share pages keep polling for a live transcript that can
 * never resolve. Guarded so videos without the flag see a 0-row update.
 */
async function clearLiveTranscriptFlag(videoId: string): Promise<void> {
	try {
		await db()
			.update(videos)
			.set({
				metadata: sql`JSON_REMOVE(COALESCE(${videos.metadata}, JSON_OBJECT()), '$.liveTranscript')`,
				updatedAt: sql`${videos.updatedAt}`,
			})
			.where(
				and(
					eq(videos.id, videoId as Video.VideoId),
					sql`JSON_EXTRACT(COALESCE(${videos.metadata}, JSON_OBJECT()), '$.liveTranscript') IS NOT NULL`,
				),
			);
	} catch (error) {
		console.warn(
			`[transcribe] Failed to clear live transcript flag for ${videoId}`,
			error,
		);
	}
}

async function markSkipped(videoId: string): Promise<void> {
	"use step";

	await db()
		.update(videos)
		.set({ transcriptionStatus: "SKIPPED" })
		.where(eq(videos.id, videoId as Video.VideoId));
	await clearLiveTranscriptFlag(videoId);
}

async function markNoAudio(videoId: string): Promise<void> {
	"use step";

	await db()
		.update(videos)
		.set({ transcriptionStatus: "NO_AUDIO" })
		.where(eq(videos.id, videoId as Video.VideoId));
	await clearLiveTranscriptFlag(videoId);
}

async function markError(videoId: string): Promise<void> {
	"use step";

	await db()
		.update(videos)
		.set({ transcriptionStatus: "ERROR" })
		.where(
			and(
				eq(videos.id, videoId as Video.VideoId),
				eq(videos.transcriptionStatus, "PROCESSING"),
			),
		);
	await clearLiveTranscriptFlag(videoId);
}

async function releaseTranscription(videoId: string): Promise<void> {
	"use step";

	await db()
		.update(videos)
		.set({ transcriptionStatus: null })
		.where(
			and(
				eq(videos.id, videoId as Video.VideoId),
				eq(videos.transcriptionStatus, "PROCESSING"),
			),
		);
}

/**
 * After an early-path deferral, put the video back on the normal
 * transcription path. Mirrors lib/transcribe.ts semantics without importing
 * it (that would be a module cycle): no-op while the mux still owns the
 * upload row — its completion queues transcription — otherwise claim and
 * start a normal (non-early) workflow right away.
 */
async function requeueAfterEarlyDefer(
	videoId: string,
	userId: string,
	aiGenerationEnabled: boolean,
): Promise<void> {
	"use step";

	const upload = await db()
		.select({ phase: videoUploads.phase })
		.from(videoUploads)
		.where(eq(videoUploads.videoId, videoId as Video.VideoId))
		.limit(1);

	if (
		upload[0]?.phase === "uploading" ||
		upload[0]?.phase === "processing" ||
		upload[0]?.phase === "generating_thumbnail"
	) {
		return;
	}

	const claim = await db()
		.update(videos)
		.set({ transcriptionStatus: "PROCESSING" })
		.where(
			and(
				eq(videos.id, videoId as Video.VideoId),
				isNull(videos.transcriptionStatus),
			),
		);
	const affectedRows = Array.isArray(claim)
		? ((claim[0] as { affectedRows?: number } | undefined)?.affectedRows ?? 0)
		: ((claim as { affectedRows?: number } | undefined)?.affectedRows ?? 0);
	if (affectedRows === 0) return;

	try {
		await start(transcribeVideoWorkflow, [
			{ videoId, userId, aiGenerationEnabled },
		]);
	} catch (error) {
		await db()
			.update(videos)
			.set({ transcriptionStatus: null })
			.where(eq(videos.id, videoId as Video.VideoId));
		throw error;
	}
}

async function extractAudio(
	videoId: string,
	userId: string,
	video: typeof videos.$inferSelect,
	tempAudioFilename = "audio-temp.mp3",
	sourceKeyOverride?: string,
): Promise<string | null> {
	"use step";

	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);

	let videoUrl: string;
	try {
		videoUrl = await resolveVideoSourceUrl(
			videoId,
			userId,
			video,
			sourceKeyOverride,
		);
	} catch (error) {
		// Instant-mode recordings can be transcribed straight from their uploaded
		// audio segments when no muxed source exists (self-hosted deployments
		// without a media server never produce a result.mp4 at all).
		if (
			!sourceKeyOverride &&
			(video.source.type === "desktopSegments" ||
				video.source.type === "desktopMP4")
		) {
			const segments = await extractAudioFromSegmentsImpl(
				videoId,
				userId,
				video,
				tempAudioFilename,
			);
			if (segments.status === "ok") return segments.audioUrl;
			if (segments.status === "no-audio") return null;
			console.warn(
				`[transcribe] Segments audio fallback unavailable for ${videoId}: ${segments.reason}`,
			);
		}
		throw error;
	}

	const useMediaServer = isMediaServerConfigured();
	console.log(
		`[transcribe] Audio detection: useMediaServer=${useMediaServer}, videoId=${videoId}`,
	);

	let hasAudio: boolean;
	let audioBuffer: Buffer;

	if (useMediaServer) {
		try {
			const probe = await probeVideoViaMediaServer(videoUrl);
			console.log(
				`[transcribe] Probe result for ${videoId}: audioCodec=${probe.audioCodec}, videoCodec=${probe.videoCodec}, duration=${probe.duration}, audioChannels=${probe.audioChannels}, sampleRate=${probe.sampleRate}`,
			);
			hasAudio = probe.audioCodec !== null;
		} catch (probeError) {
			console.error(
				`[transcribe] Probe failed for ${videoId}, falling back to audio check:`,
				probeError,
			);
			hasAudio = await checkHasAudioTrackViaMediaServer(videoUrl);
			console.log(
				`[transcribe] Fallback audio check result for ${videoId}: hasAudio=${hasAudio}`,
			);
		}

		if (!hasAudio) {
			console.log(
				`[transcribe] No audio track detected for ${videoId} via media server`,
			);
			return null;
		}

		audioBuffer = await extractAudioViaMediaServer(videoUrl);
	} else {
		hasAudio = await checkHasAudioTrack(videoUrl);
		console.log(
			`[transcribe] Local ffmpeg audio check for ${videoId}: hasAudio=${hasAudio}`,
		);
		if (!hasAudio) {
			return null;
		}

		const result = await extractAudioFromUrl(videoUrl);

		try {
			audioBuffer = await fs.readFile(result.filePath);
		} finally {
			await result.cleanup();
		}
	}

	console.log(
		`[transcribe] Extracted audio for ${videoId}: ${audioBuffer.length} bytes`,
	);

	const audioKey = `${userId}/${videoId}/${tempAudioFilename}`;

	await bucket
		.putObject(audioKey, audioBuffer, {
			contentType: "audio/mpeg",
		})
		.pipe(runWorkflowPromise);

	const audioSignedUrl = await bucket
		.getInternalSignedObjectUrl(audioKey)
		.pipe(runWorkflowPromise);

	return audioSignedUrl;
}

async function resolveVideoSourceUrl(
	videoId: string,
	userId: string,
	video: typeof videos.$inferSelect,
	sourceKeyOverride?: string,
): Promise<string> {
	const [resolvedBucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);

	const upload = await db()
		.select({ rawFileKey: videoUploads.rawFileKey })
		.from(videoUploads)
		.where(eq(videoUploads.videoId, videoId as Video.VideoId))
		.limit(1);

	const candidateKeys = (
		sourceKeyOverride
			? [sourceKeyOverride]
			: [`${userId}/${videoId}/result.mp4`, upload[0]?.rawFileKey]
	).filter(
		(value, index, values): value is string =>
			Boolean(value) && values.indexOf(value) === index,
	);

	for (const key of candidateKeys) {
		const url = await resolvedBucket
			.getInternalSignedObjectUrl(key)
			.pipe(runWorkflowPromise);
		const response = await fetchStorageUrl(url, {
			method: "GET",
			headers: { range: "bytes=0-0" },
		});

		if (response.ok) {
			console.log(`[transcribe] Using video source ${key}`);
			return url;
		}
	}

	throw new Error("Video file not accessible");
}

type SegmentsAudioExtraction =
	| { status: "ok"; audioUrl: string; durationMs: number }
	| { status: "no-audio" }
	| { status: "unavailable"; reason: string };

async function extractAudioFromSegmentsStep(
	videoId: string,
	userId: string,
	video: typeof videos.$inferSelect,
): Promise<SegmentsAudioExtraction> {
	"use step";

	return extractAudioFromSegmentsImpl(videoId, userId, video);
}

/**
 * Build the transcription audio input straight from the recording's uploaded
 * fMP4 audio segments (init.mp4 + segment_*.m4s byte-concatenate into a valid
 * fragmented MP4). Never throws: any failure reports "unavailable" so callers
 * can fall back to the muxed result.mp4 path instead of erroring the video.
 */
async function extractAudioFromSegmentsImpl(
	videoId: string,
	userId: string,
	video: typeof videos.$inferSelect,
	tempAudioFilename = "audio-temp.mp3",
): Promise<SegmentsAudioExtraction> {
	try {
		const [bucket] = await Storage.getAccessForVideo(
			decodeStorageVideo(video),
		).pipe(runWorkflowPromise);

		const segSource = new Video.SegmentsSource({
			videoId,
			ownerId: video.ownerId,
		});

		const manifestContent = await bucket
			.getObject(segSource.getManifestKey())
			.pipe(runWorkflowPromise);
		const manifestJson = Option.getOrNull(manifestContent);
		if (!manifestJson) {
			return { status: "unavailable", reason: "segment manifest not found" };
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(manifestJson);
		} catch {
			return { status: "unavailable", reason: "invalid segment manifest JSON" };
		}

		const decoded = Schema.decodeUnknownEither(Video.SegmentManifest)(parsed);
		if (Either.isLeft(decoded)) {
			return {
				status: "unavailable",
				reason: "invalid segment manifest format",
			};
		}
		const manifest = decoded.right;

		const plan = planSegmentsAudioExtraction(manifest);
		if (plan.status !== "ok") return plan;

		const segmentUrls = await Promise.all([
			bucket
				.getInternalSignedObjectUrl(segSource.getAudioInitKey())
				.pipe(runWorkflowPromise),
			...plan.entries.map((entry) =>
				bucket
					.getInternalSignedObjectUrl(segSource.getAudioSegmentKey(entry.index))
					.pipe(runWorkflowPromise),
			),
		]);

		const concatPath = join(tmpdir(), `segments-audio-${randomUUID()}.mp4`);
		try {
			const totalBytes = await downloadConcatenatedSegments(
				segmentUrls,
				concatPath,
			);
			console.log(
				`[transcribe] Assembled ${plan.entries.length} audio segments (${totalBytes} bytes) for ${videoId}`,
			);

			// The concatenated init + fragments form a valid fragmented MP4 that
			// AssemblyAI ingests directly — no transcode, and no ffmpeg binary
			// (which is not available in the serverless runtime). The temp object
			// keeps the same key regardless of container so cleanupTempAudio's
			// contract is untouched.
			const audioBuffer = await fs.readFile(concatPath);

			const audioKey = `${userId}/${videoId}/${tempAudioFilename}`;
			await bucket
				.putObject(audioKey, audioBuffer, {
					contentType: "audio/mp4",
				})
				.pipe(runWorkflowPromise);

			const audioSignedUrl = await bucket
				.getInternalSignedObjectUrl(audioKey)
				.pipe(runWorkflowPromise);

			return {
				status: "ok",
				audioUrl: audioSignedUrl,
				durationMs: plan.totalDurationMs,
			};
		} finally {
			await fs.unlink(concatPath).catch(() => {});
		}
	} catch (error) {
		return {
			status: "unavailable",
			reason: error instanceof Error ? error.message : String(error),
		};
	}
}

type SelectedBackend =
	| { backend: "transcribe" | "assemblyai"; service: null }
	| { backend: "service"; service: TranscriptionServiceConfig };

async function selectTranscriptionBackend(
	orgId: string | null,
): Promise<SelectedBackend> {
	"use step";

	const service = await activeService(orgId);
	if (service) return { backend: "service", service };
	return {
		backend: isAwsTranscribeConfigured() ? "transcribe" : "assemblyai",
		service: null,
	};
}

/**
 * The organization's correction rules, then a proofreading pass for misheard
 * names and terms (see transcript-word-fixes). The edit transcript only
 * feeds the editor's timing, so it skips the model.
 */
async function cleanTranscriptWords(
	words: TranscriptWord[],
	video: typeof videos.$inferSelect,
	purpose: TranscribePurpose,
): Promise<TranscriptWord[]> {
	const corrected = applyCorrections(words, await correctionRules(video.orgId));
	if (purpose !== "transcript") return corrected;
	const started = Date.now();
	const result = await fixMisheardWords(corrected, {
		title: video.name,
		glossary: await organizationGlossary(video.orgId),
	});
	console.log(
		`[transcribe] ${video.id}: ${result.fixes} misheard word fix(es) in ${Math.round((Date.now() - started) / 1000)}s`,
	);
	return result.words;
}

async function downloadToTemporaryFile(url: string): Promise<string> {
	const response = await fetchStorageUrl(url);
	if (!response.ok) {
		throw new Error(`Audio download failed: ${response.status}`);
	}
	const path = join(tmpdir(), `transcribe-${randomUUID()}.mp3`);
	await fs.writeFile(path, Buffer.from(await response.arrayBuffer()));
	return path;
}

interface ServiceJob {
	userId: string;
	videoId: string;
	video: typeof videos.$inferSelect;
	audioFilename: string;
	language: AiGenerationLanguage;
	videoDurationMs: number;
	purpose: TranscribePurpose;
}

const VOICE_GATEWAY_POLL_SECONDS = 15;
const VOICE_GATEWAY_MAX_WAIT_SECONDS = 4 * 60 * 60;
// It retries some failures by itself within this time.
const VOICE_GATEWAY_RECOVERY_SECONDS = 15 * 60;

/** There is no way from here to another service: a failure is a failure. */
async function transcribeWithSelectedService(
	service: TranscriptionServiceConfig,
	job: ServiceJob,
): Promise<TranscriptionArtifacts> {
	if (service.kind === "openai")
		return transcribeWithCustomService(service, job);

	await startVoiceGateway(service, job);
	let failedSeconds = 0;
	for (
		let waited = 0;
		waited < VOICE_GATEWAY_MAX_WAIT_SECONDS;
		waited += VOICE_GATEWAY_POLL_SECONDS
	) {
		await sleep(`${VOICE_GATEWAY_POLL_SECONDS}s`);
		const current = await checkVoiceGateway(service, job);
		if (current.state === "done") return finishVoiceGateway(service, job);
		if (current.state === "missing") {
			throw new FatalError("Voice Gateway no longer has this recording");
		}
		if (current.state !== "failed") {
			failedSeconds = 0;
			continue;
		}
		failedSeconds += VOICE_GATEWAY_POLL_SECONDS;
		if (failedSeconds >= VOICE_GATEWAY_RECOVERY_SECONDS) {
			throw new FatalError(`Voice Gateway failed: ${current.reason}`);
		}
	}
	throw new FatalError("Voice Gateway did not finish within 4 hours");
}

const SERVICE_RETRY_MS = 30_000;
const SERVICE_MAX_RETRY_MS = 30 * 60 * 1000;
const CLAIM_REFRESH_MS = 5 * 60 * 1000;

/**
 * Recovery restarts videos that have been PROCESSING without a change for an
 * hour, which would send the same recording, and its bill, a second time.
 */
async function refreshTranscriptionClaim(job: ServiceJob): Promise<void> {
	// An edit transcript is discarded when its video changes meanwhile.
	if (job.purpose !== "transcript") return;
	try {
		await db()
			.update(videos)
			.set({ updatedAt: new Date() })
			.where(
				and(
					eq(videos.id, job.videoId as Video.VideoId),
					eq(videos.transcriptionStatus, "PROCESSING"),
					lt(videos.updatedAt, new Date(Date.now() - CLAIM_REFRESH_MS / 2)),
				),
			);
	} catch (error) {
		console.warn(
			`[transcribe] Failed to refresh the claim on ${job.videoId}`,
			error,
		);
	}
}

async function asStep<T>(job: ServiceJob, run: () => Promise<T>): Promise<T> {
	await refreshTranscriptionClaim(job);
	const timer = setInterval(
		() => void refreshTranscriptionClaim(job),
		CLAIM_REFRESH_MS,
	);
	try {
		return await run();
	} catch (error) {
		if (
			error instanceof NoSpokenAudioError ||
			error instanceof ServiceChangedError
		) {
			throw new FatalError(error.message);
		}
		if (error instanceof TranscriptionServiceError) {
			if (!error.retryable) throw new FatalError(error.message);
			throw new RetryableError(error.message, {
				retryAfter: Math.min(
					error.retryAfterMs ?? SERVICE_RETRY_MS,
					SERVICE_MAX_RETRY_MS,
				),
			});
		}
		throw error;
	} finally {
		clearInterval(timer);
	}
}

/** What every step of one job needs; the key is read when it is used. */
async function openServiceJob(
	service: TranscriptionServiceConfig,
	job: ServiceJob,
) {
	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(job.video),
	).pipe(runWorkflowPromise);
	const folder = `${job.userId}/${job.videoId}`;
	const prefix = `${folder}/transcription-${job.purpose}/`;
	const store: ResultStore = {
		read: async (name) =>
			Option.getOrNull(
				await bucket.getObject(prefix + name).pipe(runWorkflowPromise),
			),
		write: async (name, body) => {
			await bucket
				.putObject(prefix + name, body, { contentType: "application/json" })
				.pipe(runWorkflowPromise);
		},
		remove: async (name) => {
			await bucket.deleteObject(prefix + name).pipe(runWorkflowPromise);
		},
	};
	const readKey = () => readServiceKey(job.video.orgId, service);
	return {
		store,
		readKey,
		access: async () => ({
			baseUrl: service.baseUrl,
			apiKey: await readKey(),
		}),
		fingerprint: configFingerprint(
			service,
			job.language,
			JSON.stringify(job.video.source),
		),
		language: job.language === "auto" ? null : job.language,
		terms: async () =>
			service.sendVocabulary
				? vocabularyPrompt(await organizationGlossary(job.video.orgId))
				: "",
		withAudio: async <T>(use: (path: string) => Promise<T>): Promise<T> => {
			const path = await downloadToTemporaryFile(
				await bucket
					.getInternalSignedObjectUrl(`${folder}/${job.audioFilename}`)
					.pipe(runWorkflowPromise),
			);
			try {
				return await use(path);
			} finally {
				await fs.rm(path, { force: true });
			}
		},
	};
}

async function serviceArtifacts(
	result: TranscriptResult,
	job: ServiceJob,
): Promise<TranscriptionArtifacts> {
	const editTranscript = createEditTranscript(
		transcriptResultToEditResult({
			...result,
			words: await cleanTranscriptWords(
				joinCharacters(result.words),
				job.video,
				job.purpose,
			),
		}),
		job.videoDurationMs > 0
			? job.videoDurationMs
			: result.durationSeconds * 1000,
	);
	if (editTranscript.words.length === 0) {
		throw new FatalError("The service returned no words within the recording");
	}
	return {
		vtt: editTranscriptWordsToCaptionVtt(editTranscript.words),
		editTranscript: serializeEditTranscript(editTranscript),
	};
}

async function transcribeWithCustomService(
	service: TranscriptionServiceConfig,
	job: ServiceJob,
): Promise<TranscriptionArtifacts> {
	"use step";

	return asStep(job, async () => {
		const started = Date.now();
		const open = await openServiceJob(service, job);
		const prompt = await open.terms();
		const result = await open.withAudio((audioPath) =>
			runCustomTranscription({
				config: service,
				audioPath,
				fingerprint: open.fingerprint,
				store: open.store,
				transcribe: async (audio, durationSeconds) =>
					transcribeWithOpenAIService({
						config: service,
						apiKey: await open.readKey(),
						audio,
						durationSeconds,
						language: open.language,
						prompt,
					}),
			}),
		);
		console.log(
			`[transcribe] ${job.videoId}: custom service finished in ${Math.round((Date.now() - started) / 1000)}s`,
		);
		return serviceArtifacts(result, job);
	});
}

async function startVoiceGateway(
	service: TranscriptionServiceConfig,
	job: ServiceJob,
): Promise<void> {
	"use step";

	return asStep(job, async () => {
		const open = await openServiceJob(service, job);
		await startVoiceGatewayRun({
			store: open.store,
			fingerprint: open.fingerprint,
			access: open.access,
			options: {
				mode: service.model as VoiceGatewayMode,
				language: open.language,
				hotwords: await open.terms(),
			},
			audio: () =>
				open.withAudio(async (path) => {
					const { filePath } = await transcodeForTranscription(path);
					try {
						return await fs.readFile(filePath);
					} finally {
						await fs.rm(filePath, { force: true });
					}
				}),
		});
	});
}

async function checkVoiceGateway(
	service: TranscriptionServiceConfig,
	job: ServiceJob,
): Promise<VoiceGatewayState> {
	"use step";

	return asStep(job, async () =>
		checkVoiceGatewayRun(await openServiceJob(service, job)),
	);
}
// One unanswered question should not lose hours of finished work.
checkVoiceGateway.maxRetries = 20;

async function finishVoiceGateway(
	service: TranscriptionServiceConfig,
	job: ServiceJob,
): Promise<TranscriptionArtifacts> {
	"use step";

	return asStep(job, async () => {
		const result = await finishVoiceGatewayRun(
			await openServiceJob(service, job),
		);
		console.log(`[transcribe] ${job.videoId}: Voice Gateway finished`);
		return serviceArtifacts(result, job);
	});
}

async function transcribeWithAwsTranscribe(
	userId: string,
	videoId: string,
	video: typeof videos.$inferSelect,
	audioFilename: string,
	language: AiGenerationLanguage,
	videoDurationMs: number,
	purpose: TranscribePurpose = "transcript",
): Promise<TranscriptionArtifacts> {
	"use step";

	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);
	const outputKey = transcribeOutputKey(userId, videoId, purpose);
	const inputKey = `${userId}/${videoId}/${audioFilename}`;
	const chunkKeys: string[] = [];
	let localAudio: Promise<string> | undefined;
	const downloadAudio = () => {
		localAudio ??= (async () => {
			const url = await bucket
				.getInternalSignedObjectUrl(inputKey)
				.pipe(runWorkflowPromise);
			return downloadToTemporaryFile(url);
		})();
		return localAudio;
	};

	const result = await runTranscribeJob({
		bucket: serverEnv().CAP_AWS_BUCKET,
		inputKey,
		outputKey,
		jobName: transcribeJobName(videoId, purpose),
		language,
		vocabularies: await readyVocabularies(video.orgId),
		readOutput: async () => {
			const object = await bucket.getObject(outputKey).pipe(runWorkflowPromise);
			return Option.isSome(object) ? object.value : null;
		},
		maxWaitMs: Math.max(60 * 60 * 1000, 2 * videoDurationMs),
		sync: {
			// Unknown durations go as one request; past an hour that fails over to
			// a batch job.
			durationSeconds: Math.max(0, videoDurationMs / 1000),
			chunkKey: async (chunk, index) => {
				const key = `${userId}/${videoId}/transcribe-chunk-${purpose}-${index}.mp3`;
				const audio = await cutMp3(
					await downloadAudio(),
					chunk.startSeconds,
					chunk.durationSeconds,
				);
				await bucket
					.putObject(key, audio, { contentType: "audio/mpeg" })
					.pipe(runWorkflowPromise);
				chunkKeys.push(key);
				return key;
			},
			samplesKey: async (samples) => {
				const key = `${userId}/${videoId}/transcribe-samples-${purpose}.wav`;
				const audio = await mp3StretchesToWav(
					await downloadAudio(),
					samples,
					SAMPLE_GAP_SECONDS,
				);
				await bucket
					.putObject(key, audio, { contentType: "audio/wav" })
					.pipe(runWorkflowPromise);
				chunkKeys.push(key);
				return key;
			},
			writeOutput: (output) =>
				bucket
					.putObject(outputKey, output, { contentType: "application/json" })
					.pipe(runWorkflowPromise),
			cleanup: async () => {
				for (const key of chunkKeys) {
					await bucket.deleteObject(key).pipe(runWorkflowPromise);
				}
				const path = await localAudio?.catch(() => null);
				if (path) await fs.rm(path, { force: true });
			},
		},
	});

	const durationMs =
		videoDurationMs > 0 ? videoDurationMs : result.durationSeconds * 1000;
	const editTranscript = createEditTranscript(
		transcriptResultToEditResult({
			...result,
			words: await cleanTranscriptWords(result.words, video, purpose),
		}),
		durationMs,
	);

	return {
		vtt: editTranscriptWordsToCaptionVtt(editTranscript.words),
		editTranscript: serializeEditTranscript(editTranscript),
	};
}

async function transcribeEditTranscriptWithAwsTranscribe(
	userId: string,
	videoId: string,
	video: typeof videos.$inferSelect,
	audioFilename: string,
	videoDurationSeconds: number,
): Promise<string> {
	"use step";

	const artifacts = await transcribeWithAwsTranscribe(
		userId,
		videoId,
		video,
		audioFilename,
		"auto",
		videoDurationSeconds * 1000,
		"edit-transcript",
	);
	return artifacts.editTranscript;
}

async function transcribeWithAssemblyAI(
	audioUrl: string,
	language: AiGenerationLanguage,
	videoDurationMs: number,
): Promise<TranscriptionArtifacts> {
	"use step";

	const audioResponse = await fetchStorageUrl(audioUrl);
	if (!audioResponse.ok) {
		throw new Error(
			`Audio URL not accessible: ${audioResponse.status} ${audioResponse.statusText}`,
		);
	}

	const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
	const client = createAssemblyAIClient();

	const transcript = await client.transcripts.transcribe({
		audio: audioBuffer,
		...getAssemblyAITranscriptionOptions(language),
		disfluencies: true,
	});

	console.log(
		`[transcribe] AssemblyAI transcript ${transcript.id} finished with status=${transcript.status}, model=${transcript.speech_model_used ?? "unknown"}`,
	);

	if (transcript.status === "error") {
		const transcriptError = transcript.error ?? "Unknown error";
		const message = `AssemblyAI transcription failed (id=${transcript.id}, language=${language}): ${transcriptError}`;

		if (transcriptError.toLowerCase().includes("no spoken audio")) {
			throw new FatalError(message);
		}

		throw new Error(message);
	}

	// One paid pass produces both artifacts: the immutable word transcript (in
	// the original media timeline) and the caption VTT derived from those words.
	const durationMs =
		videoDurationMs > 0
			? videoDurationMs
			: (transcript.audio_duration ?? 0) * 1000;
	const editTranscript = createEditTranscript(transcript, durationMs);

	return {
		vtt: editTranscriptWordsToCaptionVtt(editTranscript.words),
		editTranscript: serializeEditTranscript(editTranscript),
	};
}

async function transcribeEditTranscriptWithAssemblyAI(
	audioUrl: string,
	videoDurationSeconds: number,
): Promise<string> {
	"use step";

	const audioResponse = await fetchStorageUrl(audioUrl);
	if (!audioResponse.ok) {
		throw new Error(
			`Audio URL not accessible: ${audioResponse.status} ${audioResponse.statusText}`,
		);
	}

	const audioBuffer = Buffer.from(await audioResponse.arrayBuffer());
	const client = createAssemblyAIClient();
	const transcript = await client.transcripts.transcribe({
		audio: audioBuffer,
		...getAssemblyAITranscriptionOptions("auto"),
		disfluencies: true,
	});

	console.log(
		`[transcribe] AssemblyAI editable transcript ${transcript.id} finished with status=${transcript.status}, model=${transcript.speech_model_used ?? "unknown"}`,
	);

	if (transcript.status === "error") {
		throw new Error(
			`AssemblyAI editable transcription failed (id=${transcript.id}): ${transcript.error ?? "Unknown error"}`,
		);
	}

	const durationMs =
		videoDurationSeconds > 0
			? videoDurationSeconds * 1000
			: (transcript.audio_duration ?? 0) * 1000;
	return serializeEditTranscript(createEditTranscript(transcript, durationMs));
}

async function saveTranscription(
	videoId: string,
	userId: string,
	video: typeof videos.$inferSelect,
	transcription: TranscriptionArtifacts,
): Promise<void> {
	"use step";

	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);

	// A new pass hands out its letters anew, so the old names could land on
	// someone else.
	await clearSpeakers(videoId);
	await deleteTranslations(bucket, { id: videoId, ownerId: userId }).catch(
		(error: unknown) =>
			console.warn(
				`[transcribe] Failed to remove old translations of ${videoId}`,
				error,
			),
	);

	await bucket
		.putObject(`${userId}/${videoId}/transcription.vtt`, transcription.vtt, {
			contentType: "text/vtt",
		})
		.pipe(runWorkflowPromise);

	// The word transcript must always describe the ORIGINAL media. This pass ran
	// against whatever media is current, so it may only be persisted while the
	// video is un-edited; edited videos keep (or backfill) their own transcript.
	const [edit] = await db()
		.select({ videoId: videoEdits.videoId })
		.from(videoEdits)
		.where(eq(videoEdits.videoId, videoId as Video.VideoId));

	if (edit) {
		console.log(
			`[transcribe] Skipping edit transcript write for edited video ${videoId}`,
		);
	} else {
		await bucket
			.putObject(
				getEditTranscriptObjectKey(userId, videoId),
				encryptEditTranscriptObject(
					transcription.editTranscript,
					userId,
					videoId,
				),
				{ contentType: "application/octet-stream" },
			)
			.pipe(runWorkflowPromise);
	}

	await db()
		.update(videos)
		.set({ transcriptionStatus: "COMPLETE" })
		.where(eq(videos.id, videoId as Video.VideoId));

	// The canonical transcript supersedes the provisional live transcript, so
	// drop the artifact and its metadata flag. Never fatal: a leftover live
	// artifact is unused once transcriptionStatus is COMPLETE.
	if (
		video.source.type === "desktopSegments" ||
		video.source.type === "desktopMP4"
	) {
		try {
			await bucket
				.deleteObject(getLiveTranscriptObjectKey(userId, videoId))
				.pipe(runWorkflowPromise);
		} catch (error) {
			console.warn(
				`[transcribe] Failed to clean up live transcript for ${videoId}`,
				error,
			);
		}
		await clearLiveTranscriptFlag(videoId);
	}
}

async function saveEditTranscriptBackfill(
	videoId: string,
	userId: string,
	requestId: string,
	video: typeof videos.$inferSelect,
	editTranscript: string,
) {
	"use step";

	const [bucket] = await Storage.getAccessForVideo(
		decodeStorageVideo(video),
	).pipe(runWorkflowPromise);

	if (!(await canPersistEditTranscriptBackfill(videoId, requestId, video)))
		return;

	await bucket
		.putObject(
			getEditTranscriptObjectKey(userId, videoId),
			encryptEditTranscriptObject(editTranscript, userId, videoId),
			{
				contentType: "application/octet-stream",
			},
		)
		.pipe(runWorkflowPromise);
	await clearEditTranscriptBackfill(videoId, requestId);
}

async function saveEditTranscriptBackfillError(
	videoId: string,
	requestId: string,
	video: typeof videos.$inferSelect,
) {
	"use step";

	if (!(await canPersistEditTranscriptBackfill(videoId, requestId, video)))
		return;

	await db()
		.update(videos)
		.set({
			metadata: sql`JSON_SET(COALESCE(${videos.metadata}, JSON_OBJECT()), '$.editTranscriptBackfill.status', 'error')`,
			updatedAt: sql`${videos.updatedAt}`,
		})
		.where(
			and(
				eq(videos.id, videoId as Video.VideoId),
				sql`JSON_UNQUOTE(JSON_EXTRACT(${videos.metadata}, '$.editTranscriptBackfill.requestId')) = ${requestId}`,
			),
		);
}

async function canPersistEditTranscriptBackfill(
	videoId: string,
	requestId: string,
	video: typeof videos.$inferSelect,
) {
	const [[currentVideo], [activeUpload]] = await Promise.all([
		db()
			.select({
				duration: videos.duration,
				metadata: videos.metadata,
				transcriptionStatus: videos.transcriptionStatus,
				updatedAt: videos.updatedAt,
			})
			.from(videos)
			.where(eq(videos.id, videoId as Video.VideoId)),
		db()
			.select({ phase: videoUploads.phase })
			.from(videoUploads)
			.where(eq(videoUploads.videoId, videoId as Video.VideoId))
			.limit(1),
	]);

	return (
		currentVideo?.transcriptionStatus === "COMPLETE" &&
		currentVideo.duration === video.duration &&
		currentVideo.updatedAt.getTime() === video.updatedAt.getTime() &&
		getEditTranscriptBackfillStatus(currentVideo.metadata)?.requestId ===
			requestId &&
		!activeUpload
	);
}

async function clearEditTranscriptBackfill(videoId: string, requestId: string) {
	await db()
		.update(videos)
		.set({
			metadata: sql`JSON_REMOVE(COALESCE(${videos.metadata}, JSON_OBJECT()), '$.editTranscriptBackfill')`,
			updatedAt: sql`${videos.updatedAt}`,
		})
		.where(
			and(
				eq(videos.id, videoId as Video.VideoId),
				sql`JSON_UNQUOTE(JSON_EXTRACT(${videos.metadata}, '$.editTranscriptBackfill.requestId')) = ${requestId}`,
			),
		);
}

async function cleanupTempAudio(
	videoId: string,
	userId: string,
	video: typeof videos.$inferSelect,
	tempAudioFilename = "audio-temp.mp3",
): Promise<void> {
	"use step";

	const audioKey = `${userId}/${videoId}/${tempAudioFilename}`;

	try {
		const [bucket] = await Storage.getAccessForVideo(
			decodeStorageVideo(video),
		).pipe(runWorkflowPromise);

		await bucket.deleteObject(audioKey).pipe(runWorkflowPromise);
	} catch (error) {
		console.error(
			`[transcribe] Failed to cleanup temp audio file: ${audioKey}`,
			error,
		);
	}
}

async function queueAiGeneration(
	videoId: string,
	userId: string,
): Promise<void> {
	"use step";

	await startAiGeneration(videoId as Video.VideoId, userId);
}

async function queueKnowledge(videoId: string): Promise<void> {
	"use step";

	await queueKnowledgeIndex(videoId);
}

async function queueVisualTimeline(videoId: string): Promise<void> {
	"use step";

	let state: VisualTimelineState | null = null;
	try {
		const [video] = await db()
			.select()
			.from(videos)
			.where(eq(videos.id, videoId as Video.VideoId))
			.limit(1);
		if (video) {
			state = await ensureVisualTimeline(video, { suggestSpeakers: true });
		}
	} catch (error) {
		console.error(
			`[transcribe] Failed to queue visual timeline for ${videoId}`,
			error,
		);
	}
	// A started timeline asks for these itself, once it has the frames.
	if (state !== "started") await queueSpeakerSuggestions(videoId);
}

async function _markEnhancedAudioProcessing(videoId: string): Promise<void> {
	"use step";

	const [video] = await db()
		.select({ metadata: videos.metadata })
		.from(videos)
		.where(eq(videos.id, videoId as Video.VideoId));

	const currentMetadata = (video?.metadata as VideoMetadata) || {};

	await db()
		.update(videos)
		.set({
			metadata: {
				...currentMetadata,
				enhancedAudioStatus: "PROCESSING",
			},
		})
		.where(eq(videos.id, videoId as Video.VideoId));
}

async function _enhanceAndSaveAudio(
	videoId: string,
	userId: string,
	audioUrl: string,
	video: typeof videos.$inferSelect,
): Promise<void> {
	"use step";

	console.log(`[transcribe] Starting audio enhancement for video ${videoId}`);

	try {
		const enhancedBuffer = await enhanceAudioFromUrl(audioUrl);
		console.log(
			`[transcribe] Audio enhanced, saving to S3 (${enhancedBuffer.length} bytes)`,
		);

		const [bucket] = await Storage.getAccessForVideo(
			decodeStorageVideo(video),
		).pipe(runWorkflowPromise);

		const enhancedAudioKey = `${userId}/${videoId}/enhanced-audio.${ENHANCED_AUDIO_EXTENSION}`;

		await bucket
			.putObject(enhancedAudioKey, enhancedBuffer, {
				contentType: ENHANCED_AUDIO_CONTENT_TYPE,
			})
			.pipe(runWorkflowPromise);

		const [videoRecord] = await db()
			.select({ metadata: videos.metadata })
			.from(videos)
			.where(eq(videos.id, videoId as Video.VideoId));

		const currentMetadata = (videoRecord?.metadata as VideoMetadata) || {};

		await db()
			.update(videos)
			.set({
				metadata: {
					...currentMetadata,
					enhancedAudioStatus: "COMPLETE",
				},
			})
			.where(eq(videos.id, videoId as Video.VideoId));
	} catch (error) {
		console.error(
			`[transcribe] Audio enhancement failed for video ${videoId}:`,
			error,
		);

		const [video] = await db()
			.select({ metadata: videos.metadata })
			.from(videos)
			.where(eq(videos.id, videoId as Video.VideoId));

		const currentMetadata = (video?.metadata as VideoMetadata) || {};

		await db()
			.update(videos)
			.set({
				metadata: {
					...currentMetadata,
					enhancedAudioStatus: "ERROR",
				},
			})
			.where(eq(videos.id, videoId as Video.VideoId));
	}
}
