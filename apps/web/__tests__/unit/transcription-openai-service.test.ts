import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { NoSpokenAudioError } from "@/lib/transcription/normalize";
import { transcribeWithOpenAIService } from "@/lib/transcription/openai-service";
import { TranscriptionServiceError } from "@/lib/transcription/service-http";

let server: Server | undefined;
afterEach(async () => {
	server?.closeAllConnections();
	await new Promise((resolve) =>
		server ? server.close(resolve) : resolve(null),
	);
	server = undefined;
});

type Received = { path: string; authorization?: string; form: FormData };

const service = async (body: string) => {
	const received: Received[] = [];
	server = createServer(async (request, response) => {
		const chunks: Buffer[] = [];
		for await (const chunk of request) chunks.push(chunk as Buffer);
		received.push({
			path: request.url ?? "",
			authorization: request.headers.authorization,
			form: await new Response(Buffer.concat(chunks), {
				headers: { "content-type": request.headers["content-type"] ?? "" },
			}).formData(),
		});
		response.end(body);
	});
	await new Promise<void>((resolve) =>
		server?.listen(0, "127.0.0.1", () => resolve()),
	);
	return {
		received,
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/openai/v1`,
	};
};

const transcript = JSON.stringify({
	language: "en",
	duration: 1,
	text: "hi",
	words: [{ word: "hi", start: 0, end: 1 }],
	segments: [],
});

const call = (
	baseUrl: string,
	extra: Partial<Parameters<typeof transcribeWithOpenAIService>[0]> = {},
) =>
	transcribeWithOpenAIService({
		config: {
			kind: "openai",
			baseUrl,
			model: "large-v3",
			maxUploadMb: 25,
			maxChunkMinutes: null,
			sendVocabulary: true,
		},
		apiKey: "sk-1",
		audio: new Uint8Array([1, 2, 3]),
		durationSeconds: 1,
		language: "zh",
		prompt: "派单",
		classify: () => "private",
		...extra,
	});

describe("transcribeWithOpenAIService", () => {
	it("sends the documented request and reads the transcript", async () => {
		const { baseUrl, received } = await service(transcript);
		const result = await call(baseUrl);

		expect(result.words.map((word) => word.text)).toEqual(["hi"]);
		expect(result.model).toBe("large-v3");
		const [request] = received;
		expect(request?.path).toBe("/openai/v1/audio/transcriptions");
		expect(request?.authorization).toBe("Bearer sk-1");
		const form = request?.form;
		expect(form?.get("model")).toBe("large-v3");
		expect(form?.get("response_format")).toBe("verbose_json");
		expect(form?.getAll("timestamp_granularities[]")).toEqual([
			"word",
			"segment",
		]);
		expect(form?.get("language")).toBe("zh");
		expect(form?.get("prompt")).toBe("派单");
		const file = form?.get("file") as File;
		expect(file.name).toBe("audio.mp3");
		expect(file.type).toBe("audio/mpeg");
		expect(new Uint8Array(await file.arrayBuffer())).toEqual(
			new Uint8Array([1, 2, 3]),
		);
	});

	it("leaves out what is not set", async () => {
		const { baseUrl, received } = await service(transcript);
		await call(baseUrl, { apiKey: null, language: null, prompt: "" });
		expect(received[0]?.authorization).toBeUndefined();
		expect(received[0]?.form.has("language")).toBe(false);
		expect(received[0]?.form.has("prompt")).toBe(false);
	});

	it("sends a two-letter language", async () => {
		const { baseUrl, received } = await service(transcript);
		await call(baseUrl, { language: "zh-Hant" });
		expect(received[0]?.form.get("language")).toBe("zh");
	});

	it.each([
		["<html>Sign in</html>", "The service did not return JSON"],
		['{"text":"hi"}', "The service returned no timestamps"],
	])("does not retry the answer %s", async (body, message) => {
		const { baseUrl } = await service(body);
		const error = await call(baseUrl).catch((reason: unknown) => reason);
		expect(error).toBeInstanceOf(TranscriptionServiceError);
		expect((error as TranscriptionServiceError).retryable).toBe(false);
		expect((error as Error).message).toBe(message);
	});

	it("reports silence as silence", async () => {
		const { baseUrl } = await service(
			'{"text":"","words":[],"segments":[],"language":"zh"}',
		);
		await expect(call(baseUrl)).rejects.toBeInstanceOf(NoSpokenAudioError);
	});
});
