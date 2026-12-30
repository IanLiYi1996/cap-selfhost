// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TranscriptionService } from "@/app/(org)/dashboard/settings/organization/transcription/TranscriptionService";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@cap/ui", () => ({
	Button: ({ children, onClick, disabled }: ComponentProps<"button">) => (
		<button type="button" onClick={onClick} disabled={disabled}>
			{children}
		</button>
	),
	Input: (props: ComponentProps<"input">) => <input {...props} />,
}));

const service = {
	kind: "openai",
	baseUrl: "https://asr.example.com/v1",
	model: "large-v3",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
	active: true,
	hasKey: true,
	keyHint: "3f9a",
	lastTest: null,
};
const passed = {
	testedAt: "2026-12-26T00:00:00.000Z",
	passed: true,
	wordTimes: true,
	speakers: false,
	punctuation: true,
	seconds: 4.2,
	text: "今天先定发布时间。",
	error: null,
};

let root: Root;
let host: HTMLDivElement;
let state: Record<string, unknown>;
let testResult: Record<string, unknown>;
let sent: { url: string; method: string; body: Record<string, unknown> }[];
const onActive = vi.fn();

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	sent = [];
	onActive.mockReset();
	testResult = passed;
	state = {
		canEdit: true,
		deploymentDefault: "Amazon Transcribe",
		services: [],
	};
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		if (init?.body) {
			sent.push({
				url,
				method: init.method ?? "GET",
				body: JSON.parse(String(init.body)),
			});
		}
		return Response.json(url.endsWith("/test") ? testResult : state);
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const render = () =>
	act(async () => root.render(<TranscriptionService onActive={onActive} />));
const button = (name: string) =>
	[...host.querySelectorAll("button")].find(
		(entry) => entry.textContent === name,
	);
const click = (element: Element | undefined | null) =>
	act(async () => (element as HTMLElement).click());
const radio = (name: string) =>
	[...host.querySelectorAll("label")]
		.find((entry) => entry.textContent?.includes(name))
		?.querySelector("input");
const field = (label: string) =>
	host.querySelector<HTMLInputElement>(`[aria-label="${label}"]`);
const type = (label: string, value: string) =>
	act(async () => {
		const input = field(label) as HTMLInputElement;
		const prototype =
			input.tagName === "SELECT"
				? HTMLSelectElement.prototype
				: HTMLInputElement.prototype;
		Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(
			input,
			value,
		);
		input.dispatchEvent(
			new Event(input.tagName === "SELECT" ? "change" : "input", {
				bubbles: true,
			}),
		);
	});

describe("TranscriptionService", () => {
	it("offers the deployment default, a custom service and Voice Gateway", async () => {
		await render();
		const labels = [...host.querySelectorAll('input[type="radio"]')].map(
			(input) => input.closest("label")?.textContent,
		);
		expect(labels).toHaveLength(3);
		expect(labels[0]).toContain("Amazon Transcribe");
		expect(labels[0]).toContain("deployment default");
		expect(labels[1]).toContain("Custom service");
		expect(labels[2]).toContain("Voice Gateway");
		expect(radio("Amazon Transcribe")?.checked).toBe(true);
		expect(field("Base URL")).toBeNull();
	});

	it("shows Voice Gateway's own fields and keeps the other form", async () => {
		await render();
		await click(radio("Custom service"));
		await type("Base URL", "https://asr.example.com/v1");
		await type("Model", "large-v3");
		await click(radio("Voice Gateway"));
		expect(field("Base URL")?.value).toBe("");
		expect(
			[...(field("Recognition")?.querySelectorAll("option") ?? [])].map(
				(option) => option.textContent,
			),
		).toEqual(["Lambda", "GPU"]);
		for (const label of ["Model", "Max upload", "Max length"]) {
			expect(field(label)).toBeNull();
		}
		expect(host.textContent).toContain(
			"Recordings are also stored in Voice Gateway, for 7 days by default. Deleting a video here does not delete that copy.",
		);
		await click(radio("Custom service"));
		expect(field("Base URL")?.value).toBe("https://asr.example.com/v1");
		expect(field("Model")?.value).toBe("large-v3");
	});

	it("shows a saved key by its end and asks again for a new host", async () => {
		state = { ...state, services: [service] };
		await render();
		expect(host.textContent).toContain("Saved · ends in 3f9a");
		expect(button("Replace")).toBeTruthy();
		expect(button("Remove")).toBeTruthy();
		expect(field("API key")).toBeNull();

		await type("Base URL", "https://asr.example.com/v2");
		expect(field("API key")).toBeNull();
		await type("Base URL", "https://other.example.com/v1");
		expect(field("API key")?.required).toBe(true);
		expect(button("Test")?.disabled).toBe(true);
		await type("API key", "sk-new");
		await click(button("Test"));
		expect(sent[0]).toMatchObject({
			url: "/api/organization/transcription-service/test",
			body: { key: { action: "replace", key: "sk-new" } },
		});
	});

	it("saves only what passed the test", async () => {
		await render();
		await click(radio("Custom service"));
		await type("Base URL", "https://asr.example.com/v1");
		await type("Model", "large-v3");
		expect(button("Save")?.disabled).toBe(true);

		await click(button("Test"));
		expect(host.textContent).toContain("今天先定发布时间。");
		expect(host.textContent).toContain("4.2 s");
		for (const label of ["Word times", "Speakers", "Punctuation"]) {
			expect(host.textContent).toContain(label);
		}
		expect(button("Save")?.disabled).toBe(false);

		await type("Model", "other");
		expect(button("Save")?.disabled).toBe(true);
		await type("Model", "large-v3");
		state = { ...state, services: [{ ...service, lastTest: passed }] };
		await click(button("Save"));
		expect(sent.at(-1)).toMatchObject({
			method: "PUT",
			body: {
				use: "custom",
				active: true,
				config: {
					kind: "openai",
					baseUrl: "https://asr.example.com/v1",
					model: "large-v3",
					maxUploadMb: 25,
					maxChunkMinutes: null,
					sendVocabulary: true,
				},
				key: { action: "keep" },
			},
		});
		expect(onActive).toHaveBeenLastCalledWith(true);
		expect(button("Save")?.disabled).toBe(true);
	});

	it("explains estimated word times and a failed test", async () => {
		await render();
		await click(radio("Voice Gateway"));
		await type("Base URL", "https://vg.example.com");
		testResult = { ...passed, wordTimes: false };
		await click(button("Test"));
		expect(host.textContent).toContain(
			"Word positions are estimated, so cuts made from the transcript may be slightly off.",
		);
		testResult = {
			...passed,
			passed: false,
			error: "The service answered 401",
		};
		await click(button("Test"));
		expect(host.querySelector('[role="alert"]')?.textContent).toContain(
			"The service answered 401",
		);
		expect(button("Save")?.disabled).toBe(true);
	});

	it("says what still goes to the deployment default", async () => {
		state = { ...state, services: [service] };
		await render();
		expect(host.textContent).toContain(
			"Live captions and desktop meeting clips still use Amazon Transcribe.",
		);
		expect(host.textContent).not.toContain("nothing is sent elsewhere");
	});

	it("returns to the deployment default without a test", async () => {
		state = { ...state, services: [service] };
		await render();
		expect(onActive).toHaveBeenLastCalledWith(true);
		await click(radio("Amazon Transcribe"));
		expect(button("Save")?.disabled).toBe(false);
		state = { ...state, services: [{ ...service, active: false }] };
		await click(button("Save"));
		expect(sent.at(-1)?.body).toEqual({ use: "default" });
		expect(onActive).toHaveBeenLastCalledWith(false);
	});

	it("shows members the service without controls", async () => {
		state = { ...state, canEdit: false, services: [service] };
		await render();
		expect(host.textContent).toContain("https://asr.example.com/v1");
		expect(host.textContent).toContain("large-v3");
		expect(host.querySelectorAll("input, select, button")).toHaveLength(0);
	});
});
