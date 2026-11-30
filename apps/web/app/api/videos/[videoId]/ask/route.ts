import { isCrossSiteCookieWrite } from "@cap/database/auth/request-site";
import { getCurrentUser } from "@cap/database/auth/session";
import { serverEnv } from "@cap/env";
import type { Video } from "@cap/web-domain";
import { stepCountIs, streamText } from "ai";
import type { NextRequest } from "next/server";
import { createRateLimiter } from "@/lib/ai/memory-rate-limit";
import { isAiConfigured } from "@/lib/ai/provider";
import { streamAnswer } from "@/lib/ai/stream-answer";
import { isPythonEnabled, PythonSandbox } from "@/lib/artifacts/python";
import {
	ARTIFACT_INSTRUCTIONS,
	createArtifactTools,
	PYTHON_INSTRUCTIONS,
} from "@/lib/artifacts/tools";
import { materialSearchFor } from "@/lib/knowledge/material-search";
import { updateJsonObject } from "@/lib/video-materials/storage";
import {
	createLookAtTool,
	loadAskContext,
	parseAskRequest,
} from "@/lib/video-qa/ask";
import { appendHistory, askHistoryKey } from "@/lib/video-qa/history";
import { recordingImageSource } from "@/lib/video-qa/images";
import { createMaterialTools } from "@/lib/video-qa/material-tools";

export const dynamic = "force-dynamic";

const ANSWER_TIMEOUT_MS = 6 * 60 * 1000;
// A slide deck's spec is written as one tool call.
const ANSWER_MAX_OUTPUT_TOKENS = 16_000;
// Reading materials page by page, running Python and building a file each
// take steps before the answer.
const MAX_STEPS = 12;

const RECORDING_IMAGE_REFS = `Image refs for files: frame@<seconds> is the recording's screen at that time (the stored frame nearest it); material:<file name>#<page> is a page of a material.`;

const isRateLimited = createRateLimiter(60_000, 12);

const STATUS_ERRORS = {
	not_found: { status: 404, error: "Video not found." },
	disabled: { status: 403, error: "Q&A is turned off for this video." },
	not_ready: {
		status: 409,
		error: "The transcript is not ready yet. Try again once it appears.",
	},
	too_long: {
		status: 413,
		error:
			"This recording and its materials are too long to answer questions about. Remove a large material and try again.",
	},
} as const;

export async function POST(
	request: NextRequest,
	props: RouteContext<"/api/videos/[videoId]/ask">,
) {
	if (!isAiConfigured("chat-streaming")) {
		return Response.json(
			{ error: "Q&A is not available right now." },
			{ status: 503 },
		);
	}

	// Answers run on this deployment's Bedrock account, so only signed-in users
	// can ask, even on a public video; anonymous viewers still watch and read.
	const user = isCrossSiteCookieWrite(request) ? null : await getCurrentUser();
	if (!user) {
		return Response.json(
			{ error: "Sign in to ask questions about this video." },
			{ status: 401 },
		);
	}

	const { videoId } = (await props.params) as { videoId: Video.VideoId };

	let payload: unknown;
	try {
		payload = await request.json();
	} catch {
		return Response.json({ error: "Invalid request." }, { status: 400 });
	}
	const parsed = parseAskRequest(payload);
	if ("error" in parsed) {
		return Response.json({ error: parsed.error }, { status: 400 });
	}

	if (isRateLimited(user.id)) {
		return Response.json(
			{ error: "Too many questions right now. Try again in a minute." },
			{ status: 429 },
		);
	}

	const context = await loadAskContext(videoId);
	if (context.status !== "ok") {
		const { status, error } = STATUS_ERRORS[context.status];
		return Response.json({ error }, { status });
	}

	const materialTools = createMaterialTools({
		bucket: context.bucket,
		materials: context.materials,
		context: context.materialsContext,
		search: materialSearchFor(context.video.id),
	});
	const python = isPythonEnabled() ? new PythonSandbox() : null;
	const artifactTools = createArtifactTools({
		userId: user.id,
		images: recordingImageSource({
			bucket: context.bucket,
			videoId,
			framesIndex: context.framesIndex,
			materials: context.materials,
			baseUrl: serverEnv().WEB_URL,
		}),
		links: { baseUrl: serverEnv().WEB_URL, videoId },
		context: { kind: "video", videoId },
		python,
	});
	const tools = {
		...(context.framesIndex?.frames.length
			? { look_at: createLookAtTool(context.bucket, context.framesIndex) }
			: {}),
		...materialTools,
		...artifactTools,
	};
	const [first, ...restInstructions] = context.instructions;
	const instructions = first
		? [
				{
					...first,
					content: [
						first.content,
						ARTIFACT_INSTRUCTIONS,
						RECORDING_IMAGE_REFS,
						python ? PYTHON_INSTRUCTIONS : "",
					]
						.filter(Boolean)
						.join("\n\n"),
				},
				...restInstructions,
			]
		: context.instructions;
	const abortSignal = AbortSignal.any([
		request.signal,
		AbortSignal.timeout(ANSWER_TIMEOUT_MS),
	]);

	const historyKey = askHistoryKey(context.video.ownerId, videoId, user.id);
	const saveTurn = (answer: string) =>
		updateJsonObject(context.bucket, historyKey, (raw) => ({
			next: JSON.parse(
				appendHistory(raw, parsed.question, answer, new Date().toISOString()),
			),
			result: undefined,
		})).catch((error) => {
			console.error(`[video-qa] ${videoId}: could not save history`, error);
		});

	const response = await streamAnswer({
		label: "video-qa",
		run: (selection) =>
			streamText({
				model: selection.model(),
				instructions,
				messages: [
					...parsed.history,
					{ role: "user", content: parsed.question },
				],
				maxOutputTokens: ANSWER_MAX_OUTPUT_TOKENS,
				abortSignal,
				tools,
				stopWhen: stepCountIs(MAX_STEPS),
				...(selection.providerOptions
					? { providerOptions: selection.providerOptions }
					: {}),
				onFinish: ({ totalUsage, steps }) => {
					console.log(
						`[video-qa] ${videoId} ${selection.modelId}: ${steps.length} steps, usage ${JSON.stringify(totalUsage)}`,
					);
				},
			}),
		onDone: saveTurn,
		onClose: () => {
			void python?.close();
		},
		headers: { "X-Visual-Timeline": context.timelineState },
	});

	return (
		response ??
		Response.json(
			{ error: "Q&A is having trouble right now. Try again shortly." },
			{ status: 502 },
		)
	);
}
