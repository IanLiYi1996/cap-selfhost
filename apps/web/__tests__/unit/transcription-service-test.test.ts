import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TranscriptionServiceConfig } from "@/lib/transcription/service-config";
import { testService } from "@/lib/transcription/service-test";

let server: Server | undefined;
afterEach(async () => {
	server?.closeAllConnections();
	await new Promise((resolve) =>
		server ? server.close(resolve) : resolve(null),
	);
	server = undefined;
});

const serve = async (
	answer: (route: string, authorization: string) => [number, unknown] | null,
) => {
	const routes: string[] = [];
	server = createServer(async (request, response) => {
		for await (const _ of request);
		const route = `${request.method} ${request.url}`;
		routes.push(route);
		const result = answer(route, String(request.headers.authorization));
		if (!result) return;
		response.statusCode = result[0];
		response.end(JSON.stringify(result[1]));
	});
	await new Promise<void>((resolve) =>
		server?.listen(0, "127.0.0.1", () => resolve()),
	);
	return {
		routes,
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
	};
};

const config = (
	baseUrl: string,
	kind: TranscriptionServiceConfig["kind"] = "openai",
): TranscriptionServiceConfig => ({
	kind,
	baseUrl,
	model: kind === "openai" ? "large-v3" : "lambda",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
});
const options = { classify: () => "private" as const, pollMs: 1 };

describe("testService", () => {
	it("reports word times, speakers and punctuation", async () => {
		const { baseUrl } = await serve(() => [
			200,
			{
				language: "zh",
				text: "好的。Sounds good",
				segments: [],
				words: [
					{ word: "好的。", start: 0, end: 1, speaker: "x" },
					{ word: "Sounds", start: 1, end: 2, speaker: "y" },
					{ word: "good", start: 2, end: 3, speaker: "y" },
				],
			},
		]);
		expect(await testService(config(baseUrl), "k", options)).toMatchObject({
			passed: true,
			wordTimes: true,
			speakers: true,
			punctuation: true,
			text: "好的。Sounds good",
			error: null,
		});
	});

	it("passes with segment times and no speakers", async () => {
		const { baseUrl } = await serve(() => [
			200,
			{
				language: "zh",
				text: "好的",
				segments: [{ start: 0, end: 1, text: "好的" }],
			},
		]);
		expect(await testService(config(baseUrl), null, options)).toMatchObject({
			passed: true,
			wordTimes: false,
			speakers: false,
			punctuation: false,
		});
	});

	it("fails without timestamps", async () => {
		const { baseUrl } = await serve(() => [200, { text: "好的" }]);
		expect(await testService(config(baseUrl), null, options)).toMatchObject({
			passed: false,
			error: "The service returned no timestamps",
		});
	});

	it("gives the status of a failure without the key", async () => {
		const { baseUrl } = await serve((_, authorization) => [
			401,
			{ error: `bad key ${authorization}` },
		]);
		const result = await testService(
			config(baseUrl),
			"sk-secret-key-1",
			options,
		);
		expect(result.passed).toBe(false);
		expect(result.error).toContain("401");
		expect(JSON.stringify(result)).not.toContain("sk-secret-key-1");
	});

	it("runs a Voice Gateway task to its end", async () => {
		const progress = ["queued", "processing", "done"];
		const { baseUrl, routes } = await serve((route) => {
			if (route.endsWith("/upload")) return [200, { id: "t" }];
			if (route.endsWith("/analyze_async")) return [200, { ok: true }];
			if (route.endsWith("/progress")) {
				return [200, { status: progress.shift() }];
			}
			return [
				200,
				{
					asrMode: "lambda",
					language: "zh",
					transcript: [{ speaker: "S", start: 0, end: 2, text: "好的。" }],
				},
			];
		});
		expect(
			await testService(config(baseUrl, "voice-gateway"), "k", options),
		).toMatchObject({ passed: true, wordTimes: false, speakers: true });
		expect(routes).toHaveLength(6);
	});

	it("says what to do when a Voice Gateway task does not finish in time", async () => {
		const { baseUrl } = await serve((route) =>
			route.endsWith("/upload")
				? [200, { id: "t" }]
				: [200, { status: "processing" }],
		);
		const result = await testService(config(baseUrl, "voice-gateway"), "k", {
			...options,
			timeoutMs: 100,
		});
		expect(result.passed).toBe(false);
		expect(result.error).toMatch(
			/^The test did not finish in [\d.]+ seconds\. If the service was idle, try again\.$/,
		);
	});

	it("gives the reason a Voice Gateway task failed", async () => {
		const { baseUrl } = await serve((route) =>
			route.endsWith("/upload")
				? [200, { id: "t" }]
				: [200, { status: "error", errorMessage: "GPU 没开" }],
		);
		expect(
			await testService(config(baseUrl, "voice-gateway"), "k", options),
		).toMatchObject({ passed: false, error: "GPU 没开" });
	});
});
