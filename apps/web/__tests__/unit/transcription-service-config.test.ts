import { describe, expect, it } from "vitest";
import { configFingerprint } from "@/lib/transcription/fingerprint";
import {
	keyHint,
	parseServiceConfig,
	sameOrigin,
	type TranscriptionServiceConfig,
	vocabularyPrompt,
} from "@/lib/transcription/service-config";

const config: TranscriptionServiceConfig = {
	kind: "openai",
	baseUrl: "https://asr.example.com/v1",
	model: "large-v3",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
};

const accepted = (change: Record<string, unknown>) => {
	const result = parseServiceConfig({ ...config, ...change });
	return result.ok ? result.config : null;
};

describe("parseServiceConfig", () => {
	it("trims the address and its trailing slashes", () => {
		expect(
			accepted({ baseUrl: " https://asr.example.com/v1// " })?.baseUrl,
		).toBe("https://asr.example.com/v1");
	});

	it.each([
		"https://user:pass@asr.example.com/v1",
		"https://asr.example.com/v1?key=1",
		"https://asr.example.com/v1#x",
		"ftp://asr.example.com/v1",
		"asr.example.com/v1",
		"",
	])("refuses the address %s", (baseUrl) => {
		expect(accepted({ baseUrl })).toBeNull();
	});

	it("only takes known recognition modes for Voice Gateway", () => {
		const kind = "voice-gateway";
		expect(accepted({ kind, model: "lambda" })?.model).toBe("lambda");
		expect(accepted({ kind, model: "gpu" })?.model).toBe("gpu");
		expect(accepted({ kind, model: "transcribe" })).toBeNull();
	});

	it("needs a model name and a known kind", () => {
		expect(accepted({ model: "  " })).toBeNull();
		expect(accepted({ kind: "other" })).toBeNull();
		expect(parseServiceConfig(null).ok).toBe(false);
	});

	it.each([
		[1, false],
		[2, true],
		[2000, true],
		[2001, false],
		[2.5, false],
		["25", false],
	])("max upload %s MB is accepted: %s", (maxUploadMb, ok) => {
		expect(accepted({ maxUploadMb }) !== null).toBe(ok);
	});

	it.each([
		[2, false],
		[3, true],
		[null, true],
	])("max length %s minutes is accepted: %s", (maxChunkMinutes, ok) => {
		expect(accepted({ maxChunkMinutes }) !== null).toBe(ok);
	});
});

describe("sameOrigin", () => {
	it("ignores the path but not scheme, host or port", () => {
		expect(sameOrigin("https://a.com/v1", "https://a.com/v2")).toBe(true);
		expect(sameOrigin("https://a.com/v1", "http://a.com/v1")).toBe(false);
		expect(sameOrigin("https://a.com/v1", "https://a.com:8443/v1")).toBe(false);
		expect(sameOrigin("https://a.com/v1", "https://b.com/v1")).toBe(false);
		expect(sameOrigin("https://a.com/v1", "nonsense")).toBe(false);
	});
});

describe("configFingerprint", () => {
	it("changes with everything that changes the result", () => {
		const base = configFingerprint(config, "zh", "a");
		expect(configFingerprint({ ...config }, "zh", "a")).toBe(base);
		const others = [
			configFingerprint(
				{ ...config, baseUrl: "https://b.example.com" },
				"zh",
				"a",
			),
			configFingerprint({ ...config, model: "other" }, "zh", "a"),
			configFingerprint({ ...config, maxUploadMb: 26 }, "zh", "a"),
			configFingerprint({ ...config, maxChunkMinutes: 10 }, "zh", "a"),
			configFingerprint({ ...config, sendVocabulary: false }, "zh", "a"),
			configFingerprint({ ...config, kind: "voice-gateway" }, "zh", "a"),
			configFingerprint(config, "auto", "a"),
			configFingerprint(config, "zh", "b"),
		];
		expect(new Set([base, ...others]).size).toBe(9);
	});
});

describe("vocabularyPrompt", () => {
	it("keeps the order and leaves out whole terms that do not fit", () => {
		expect(vocabularyPrompt(["派单", "GraphRAG"])).toBe("派单、GraphRAG");
		expect(vocabularyPrompt([])).toBe("");
		expect(vocabularyPrompt(["派单", "GraphRAG"], 4)).toBe("派单");
	});

	it("stays within about 200 tokens by default", () => {
		const prompt = vocabularyPrompt(
			Array.from({ length: 300 }, () => "工单系统"),
		);
		const characters = prompt.replaceAll("、", "").length;
		expect(characters * 1.5).toBeLessThanOrEqual(200);
		expect(characters % 4).toBe(0);
		expect(characters).toBeGreaterThan(80);
	});
});

describe("keyHint", () => {
	it("shows the end of long keys only", () => {
		expect(keyHint("sk-1234567890ab")).toBe("90ab");
		expect(keyHint("12345678901")).toBeNull();
	});
});
