import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoSpokenAudioError } from "@/lib/transcription/normalize";
import { TranscriptionServiceError } from "@/lib/transcription/service-http";
import {
	fetchVoiceGatewayResult,
	submitVoiceGatewayTask,
	uploadToVoiceGateway,
	type VoiceGatewayAccess,
	voiceGatewayState,
} from "@/lib/transcription/voice-gateway";

type Received = {
	route: string;
	headers: IncomingHttpHeaders;
	body: Buffer;
};
type Answer = { status?: number; body: unknown };

let server: Server;
let origin = "";
let received: Received[] = [];
let answers: Record<string, Answer> = {};
let access: VoiceGatewayAccess;

beforeEach(async () => {
	received = [];
	answers = {};
	server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		const route = `${request.method} ${request.url}`;
		received.push({
			route,
			headers: request.headers,
			body: Buffer.concat(chunks),
		});
		const answer = answers[route] ?? { status: 404, body: "<html>404</html>" };
		response.statusCode = answer.status ?? 200;
		response.end(
			typeof answer.body === "string"
				? answer.body
				: JSON.stringify(answer.body),
		);
	});
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	access = { baseUrl: origin, apiKey: "vg-key", classify: () => "private" };
});

afterEach(async () => {
	server.closeAllConnections();
	await new Promise((resolve) => server.close(resolve));
});

const json = (index: number) =>
	JSON.parse(received[index]?.body.toString() ?? "null");

describe("uploadToVoiceGateway", () => {
	it("uploads a small file in one request", async () => {
		answers["POST /api/audio/upload"] = { body: { id: "task-1", url: "/x" } };
		expect(await uploadToVoiceGateway(access, new Uint8Array([1, 2]))).toBe(
			"task-1",
		);
		const [request] = received;
		expect(request?.headers["x-mcp-api-key"]).toBe("vg-key");
		const form = await new Response(new Uint8Array(request?.body ?? []), {
			headers: { "content-type": request?.headers["content-type"] ?? "" },
		}).formData();
		const file = form.get("file") as File;
		expect(file.type).toBe("audio/mpeg");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(
			new Uint8Array([1, 2]),
		);
	});

	it("uploads a file over 25 MB in parts, without the key on the part addresses", async () => {
		const size = 25 * 1024 * 1024 + 1;
		answers["POST /api/audio/uploads"] = {
			body: { id: "task-2", upload_id: "up" },
		};
		for (const part of [1, 2, 3, 4]) {
			answers[`POST /api/audio/uploads/task-2/parts/${part}`] = {
				body: { url: `${origin}/bucket/part?n=${part}` },
			};
			answers[`PUT /bucket/part?n=${part}`] = { body: "" };
		}
		answers["POST /api/audio/uploads/task-2/complete"] = {
			body: { id: "task-2" },
		};
		expect(await uploadToVoiceGateway(access, new Uint8Array(size))).toBe(
			"task-2",
		);

		const puts = received.filter((entry) => entry.route.startsWith("PUT"));
		expect(puts.map((entry) => entry.body.length)).toEqual([
			8 * 1024 * 1024,
			8 * 1024 * 1024,
			8 * 1024 * 1024,
			1024 * 1024 + 1,
		]);
		for (const entry of received) {
			expect(entry.headers["x-mcp-api-key"]).toBe(
				entry.route.startsWith("PUT") ? undefined : "vg-key",
			);
		}
		expect(json(received.length - 1)).toMatchObject({ upload_id: "up", size });
	});

	it("refuses an answer without a task", async () => {
		answers["POST /api/audio/upload"] = { body: {} };
		await expect(
			uploadToVoiceGateway(access, new Uint8Array([1])),
		).rejects.toBeInstanceOf(TranscriptionServiceError);
	});
});

describe("submitVoiceGatewayTask", () => {
	const route = "POST /api/audio/task-1/analyze_async";

	it("asks for speakers and no summary, with the vocabulary", async () => {
		answers[route] = { body: { ok: true, status: "QUEUED" } };
		await submitVoiceGatewayTask(access, "task-1", {
			mode: "lambda",
			language: null,
			hotwords: "派单、GraphRAG",
		});
		await submitVoiceGatewayTask(access, "task-1", {
			mode: "gpu",
			language: "zh",
			hotwords: "",
		});
		expect(json(0)).toEqual({
			diarization: true,
			with_llm: false,
			asr_mode: "lambda",
			hotwords: "派单、GraphRAG",
		});
		expect(json(1)).toEqual({
			diarization: true,
			with_llm: false,
			asr_mode: "gpu",
			language: "zh",
		});
	});
});

describe("voiceGatewayState", () => {
	const progress = "GET /api/audio/task-1/progress";

	it.each([
		["init", "init"],
		["queued", "running"],
		["processing", "running"],
		["done", "done"],
	])("reads %s as %s", async (status, state) => {
		answers[progress] = { body: { status, progress: 0 } };
		expect(await voiceGatewayState(access, "task-1")).toEqual({ state });
	});

	it("gives the reason of a failure", async () => {
		answers[progress] = { body: { status: "error" } };
		answers["GET /api/audio/task-1"] = {
			body: { status: "error", errorMessage: "不是音频" },
		};
		expect(await voiceGatewayState(access, "task-1")).toEqual({
			state: "failed",
			reason: "不是音频",
		});
	});

	it("keeps the key out of the reason", async () => {
		answers[progress] = { body: { status: "error" } };
		answers["GET /api/audio/task-1"] = {
			body: { errorMessage: "refused vg-key" },
		};
		expect(await voiceGatewayState(access, "task-1")).toEqual({
			state: "failed",
			reason: "refused [redacted]",
		});
	});

	it("takes a cancelled task as failed", async () => {
		answers[progress] = { body: { status: "cancelled" } };
		expect(await voiceGatewayState(access, "task-1")).toMatchObject({
			state: "failed",
		});
	});

	it("reads a 404 web page as a missing task", async () => {
		expect(await voiceGatewayState(access, "task-1")).toEqual({
			state: "missing",
		});
	});

	it("passes other failures on", async () => {
		answers[progress] = { status: 401, body: "no" };
		await expect(voiceGatewayState(access, "task-1")).rejects.toMatchObject({
			status: 401,
			retryable: false,
		});
		answers[progress] = { body: { status: "surprise" } };
		await expect(voiceGatewayState(access, "task-1")).rejects.toThrow(
			/unknown status/,
		);
	});
});

describe("fetchVoiceGatewayResult", () => {
	it("reads words, speakers and the mode used", async () => {
		answers["GET /api/audio/task-1"] = {
			body: {
				status: "analyzed",
				asrMode: "lambda",
				language: "zh",
				transcript: [{ speaker: "SPEAKER_0", start: 1, end: 2, text: "好的" }],
			},
		};
		const result = await fetchVoiceGatewayResult(access, "task-1");
		expect(result.model).toBe("voice-gateway-lambda");
		expect(result.words.map((word) => [word.text, word.speaker])).toEqual([
			["好", "A"],
			["的", "A"],
		]);
	});

	it("reports silence", async () => {
		answers["GET /api/audio/task-1"] = { body: { transcript: [] } };
		await expect(
			fetchVoiceGatewayResult(access, "task-1"),
		).rejects.toBeInstanceOf(NoSpokenAudioError);
	});
});
