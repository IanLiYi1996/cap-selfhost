// @vitest-environment jsdom

import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PeopleClient } from "@/app/(org)/dashboard/people/PeopleClient";

const recorder = vi.hoisted(() => ({
	phase: "idle",
	durationMs: 0,
	start: vi.fn(),
	stop: vi.fn(),
	cancel: vi.fn(),
	finish: (_: { blob: Blob; durationSeconds: number }) => {},
}));
vi.mock(
	"@/app/s/[videoId]/_components/timeline/recording/useVoiceRecorder",
	() => ({
		useVoiceRecorder: ({ onFinish }: { onFinish: typeof recorder.finish }) => {
			recorder.finish = onFinish;
			return recorder;
		},
	}),
);
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@cap/ui", () => ({
	Button: ({ children, onClick, disabled }: ComponentProps<"button">) => (
		<button type="button" onClick={onClick} disabled={disabled}>
			{children}
		</button>
	),
	Input: (props: ComponentProps<"input">) => <input {...props} />,
}));
vi.mock("@/app/(org)/dashboard/_components/ConfirmationDialog", () => ({
	ConfirmationDialog: ({
		open,
		description,
		confirmLabel,
		onConfirm,
	}: {
		open: boolean;
		description: string;
		confirmLabel: string;
		onConfirm: () => void;
	}) =>
		open ? (
			<div role="dialog">
				{description}
				<button type="button" onClick={onConfirm}>
					{`Confirm ${confirmLabel}`}
				</button>
			</div>
		) : null,
}));

let root: Root;
let host: HTMLDivElement;
let people: unknown[];
let fails: boolean;
let sent: { method: string; url: string; body: unknown }[];
let pending: { suggestions: unknown[]; running: number };
let answers: Record<string, () => Response>;
let voicesAvailable: boolean;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	sent = [];
	fails = false;
	voicesAvailable = true;
	pending = { suggestions: [], running: 0 };
	answers = {};
	Object.assign(recorder, { phase: "idle", durationMs: 0 });
	vi.useFakeTimers();
	URL.createObjectURL = () => "blob:voice";
	URL.revokeObjectURL = () => {};
	people = [
		{
			id: "p1",
			name: "张三",
			aliases: ["Zhang, San"],
			meetings: 3,
			lastSeenAt: "2026-12-28T06:00:00.000Z",
			voices: 3,
			remembered: true,
			uploads: [],
		},
		{
			id: "p2",
			name: "老张",
			aliases: [],
			meetings: 0,
			lastSeenAt: null,
			voices: 0,
			remembered: false,
			uploads: [],
		},
	];
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		if (init?.method) {
			sent.push({
				method: init.method,
				url,
				body:
					init.body instanceof FormData
						? Object.fromEntries(init.body)
						: init.body
							? JSON.parse(String(init.body))
							: null,
			});
			return (
				answers[`${init.method} ${url}`]?.() ?? Response.json({ ok: true })
			);
		}
		if (answers[url]) return answers[url]();
		if (url === "/api/people/suggestions") return Response.json(pending);
		return fails
			? Response.json({ error: "x" }, { status: 500 })
			: Response.json({ people, voicesAvailable });
	});
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

const pendingName = () =>
	(pending.suggestions[0] as { name: string } | undefined)?.name;
const render = () => act(async () => root.render(<PeopleClient />));
const click = (name: string, index = 0) =>
	act(async () => {
		const target = [...host.querySelectorAll("button")].filter(
			(entry) => entry.textContent === name,
		)[index];
		if (!target) throw new Error(`No button ${name}`);
		target.click();
	});
const set = (element: Element | null, value: string, event: string) =>
	act(async () => {
		const target = element as HTMLInputElement;
		Object.getOwnPropertyDescriptor(
			Object.getPrototypeOf(target),
			"value",
		)?.set?.call(target, value);
		target.dispatchEvent(new Event(event, { bubbles: true }));
	});

describe("people you've named", () => {
	it("are listed with where they were heard", async () => {
		await render();
		const text = host.textContent;
		expect(text).toContain("People");
		expect(text).toContain("张三");
		expect(text).toContain("Zhang, San");
		expect(text).toContain("3 recordings · last on Dec 28, 2026");
		expect(text).toContain(
			"Renaming updates transcripts, not summaries that were already written.",
		);
	});

	it("can be renamed", async () => {
		await render();
		await click("Rename");
		await set(host.querySelector('[aria-label="New name"]'), "张叁", "input");
		await click("Save");
		expect(sent).toEqual([
			{ method: "PATCH", url: "/api/people/p1", body: { name: "张叁" } },
		]);
	});

	it("can lose a wrong spelling", async () => {
		await render();
		await act(async () =>
			host
				.querySelector<HTMLButtonElement>(
					'[aria-label="Forget the spelling Zhang, San"]',
				)
				?.click(),
		);
		expect(sent).toEqual([
			{
				method: "PATCH",
				url: "/api/people/p1",
				body: { removeAlias: "Zhang, San" },
			},
		]);
	});

	it("are merged only after a confirmation", async () => {
		await render();
		await set(
			host.querySelector('[aria-label="Merge 老张 into"]'),
			"p1",
			"change",
		);
		expect(sent).toEqual([]);
		expect(host.textContent).toContain("老张 will be shown as 张三");
		await click("Confirm Merge");
		expect(sent).toEqual([
			{ method: "PATCH", url: "/api/people/p2", body: { mergeInto: "p1" } },
		]);
	});

	it("are deleted only after a confirmation", async () => {
		await render();
		await click("Delete", 1);
		expect(sent).toEqual([]);
		await click("Confirm Delete");
		expect(sent).toEqual([
			{ method: "DELETE", url: "/api/people/p2", body: null },
		]);
	});

	it("explain an empty list, and a failed one differently", async () => {
		people = [];
		await render();
		expect(host.textContent).toContain(
			"No one yet. Add a voice, or name speakers on a recording's Transcript tab.",
		);
		act(() => root.unmount());
		root = createRoot(host);
		fails = true;
		await render();
		expect(host.textContent).not.toContain("No one yet");
		expect(host.textContent).toContain("could not be loaded");
	});
});

it("says whose voice is remembered, and asks before forgetting it", async () => {
	await render();
	expect(host.textContent).toContain("Voice from 3 recordings");
	expect(host.textContent?.match(/Voice from/g)).toHaveLength(1);
	await click("Forget voice");
	expect(host.querySelector("[role=dialog]")?.textContent).toContain(
		"Forget this voice? The name stays.",
	);
	expect(sent).toEqual([]);
	await click("Confirm Forget");
	expect(sent).toEqual([
		{ method: "PATCH", url: "/api/people/p1", body: { forgetVoice: true } },
	]);
});

describe("a person's voices", () => {
	it("show where each came from, and go one by one", async () => {
		answers["/api/people/p1/voices"] = () =>
			Response.json({
				voices: [
					{
						videoId: "v1",
						label: "A",
						title: "周会",
						recordedAt: "2026-12-28T06:00:00.000Z",
					},
				],
			});
		people = [
			{
				...(people[0] as object),
				uploads: [
					{
						id: "u1",
						status: "ready",
						reason: null,
						createdAt: "2026-12-29T06:00:00.000Z",
					},
				],
			},
		];
		await render();
		expect(host.textContent).toContain("Voice from 3 recordings and 1 file");
		await click("Voices");
		expect(host.querySelector('a[href="/s/v1"]')?.textContent).toBe("周会");
		await click("Remove", 0);
		await click("Remove", 1);
		expect(sent).toEqual([
			{
				method: "DELETE",
				url: "/api/people/p1/voices",
				body: { videoId: "v1", label: "A" },
			},
			{
				method: "DELETE",
				url: "/api/people/p1/voices",
				body: { uploadId: "u1" },
			},
		]);
	});

	it("say what became of one just added", async () => {
		const upload = (status: string, reason: string | null) => [
			{
				id: "p3",
				name: "新同事",
				aliases: [],
				meetings: 0,
				lastSeenAt: null,
				voices: 0,
				remembered: true,
				uploads: [
					{ id: "u1", status, reason, createdAt: "2026-12-29T06:00:00.000Z" },
				],
			},
		];
		people = upload("processing", null);
		await render();
		expect(host.textContent).toContain("Listening to the added voice…");
		people = upload("failed", "mixed");
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(host.textContent).toContain("More than one person seems to speak");
	});
});

describe("adding a voice", () => {
	const name = () => host.querySelector('[aria-label="Whose voice"]');
	const agree = () =>
		act(async () =>
			host.querySelector<HTMLInputElement>("input[type=checkbox]")?.click(),
		);
	const submit = () =>
		[...host.querySelectorAll("button")].find(
			(entry) => entry.textContent === "Add voice",
		);
	const record = (durationSeconds: number) =>
		act(async () =>
			recorder.finish({
				blob: new Blob(["x"], { type: "audio/webm" }),
				durationSeconds,
			}),
		);

	it("needs a name, a recording and consent", async () => {
		await render();
		expect(submit()?.disabled).toBe(true);
		await set(name(), "王小明", "input");
		await click("Record");
		expect(recorder.start).toHaveBeenCalledTimes(1);
		await record(30);
		expect(submit()?.disabled).toBe(true);
		await agree();
		expect(submit()?.disabled).toBe(false);
		await click("Add voice");
		expect(sent).toMatchObject([
			{
				method: "POST",
				url: "/api/people/voices",
				body: { name: "王小明", agreed: "true", audio: expect.any(File) },
			},
		]);
		expect((name() as HTMLInputElement).value).toBe("");
	});

	it("asks for more when the recording is short", async () => {
		await render();
		await set(name(), "王小明", "input");
		await agree();
		await record(8);
		expect(host.textContent).toContain("Talk for at least 15 seconds");
		expect(submit()?.disabled).toBe(true);
	});

	it("takes a file instead", async () => {
		await render();
		await set(name(), "王小明", "input");
		await agree();
		const input = host.querySelector<HTMLInputElement>("input[type=file]");
		Object.defineProperty(input, "files", {
			value: [new File(["x"], "voice.m4a", { type: "audio/mp4" })],
		});
		await act(async () =>
			input?.dispatchEvent(new Event("change", { bubbles: true })),
		);
		expect(host.textContent).toContain("voice.m4a");
		await click("Add voice");
		expect(sent).toHaveLength(1);
	});

	it("lets the same file be chosen again, and asks again for another person", async () => {
		await render();
		const input = host.querySelector<HTMLInputElement>("input[type=file]");
		const cleared = vi.fn();
		Object.defineProperty(input, "files", {
			value: [new File(["x"], "voice.m4a", { type: "audio/mp4" })],
		});
		Object.defineProperty(input, "value", { set: cleared, get: () => "" });
		await act(async () =>
			input?.dispatchEvent(new Event("change", { bubbles: true })),
		);
		expect(cleared).toHaveBeenCalledWith("");
		await agree();
		await set(name(), "李小红", "input");
		expect(
			host.querySelector<HTMLInputElement>("input[type=checkbox]")?.checked,
		).toBe(false);
	});

	it("keeps what was entered when it fails", async () => {
		answers["POST /api/people/voices"] = () =>
			Response.json({ error: "Choose a file under 25 MB." }, { status: 413 });
		await render();
		await set(name(), "王小明", "input");
		await agree();
		await record(30);
		await click("Add voice");
		expect(host.textContent).toContain("Choose a file under 25 MB.");
		expect((name() as HTMLInputElement).value).toBe("王小明");
	});

	it("stops by itself after a minute", async () => {
		Object.assign(recorder, { phase: "recording", durationMs: 60_000 });
		await render();
		expect(recorder.stop).toHaveBeenCalledTimes(1);
	});

	it("is not offered where voices cannot be kept", async () => {
		voicesAvailable = false;
		await render();
		expect(name()).toBeNull();
		expect(host.textContent).not.toContain("Recognise");
	});
});

describe("recognising people", () => {
	const suggestion = {
		videoId: "v1",
		title: "周会",
		recordedAt: "2026-12-28T06:00:00.000Z",
		label: "B",
		name: "张三",
		kind: "voice",
		at: 65,
	};

	it("puts the name on the recording after a yes", async () => {
		pending = { suggestions: [suggestion], running: 0 };
		answers["/api/videos/v1/speakers"] = () =>
			Response.json({
				version: "x1",
				speakers: [{ label: "B", name: null }],
				suggestions: [{ label: "B", candidates: [pendingName()] }],
			});
		await render();
		expect(host.textContent).toContain("Looks like 张三");
		expect(host.querySelector('a[href="/s/v1?t=65"]')).not.toBeNull();
		await click("Yes");
		expect(sent).toEqual([
			{
				method: "PUT",
				url: "/api/videos/v1/speakers",
				body: { version: "x1", names: { B: { name: "张三" } } },
			},
		]);
	});

	it("links the spelling when the screen showed it", async () => {
		pending = {
			suggestions: [{ ...suggestion, kind: "screen", name: "Zhang, San" }],
			running: 0,
		};
		answers["/api/videos/v1/speakers"] = () =>
			Response.json({
				version: "x1",
				speakers: [{ label: "B", name: null }],
				suggestions: [{ label: "B", candidates: [pendingName()] }],
			});
		await render();
		await click("Yes");
		expect(sent[0]?.body).toEqual({
			version: "x1",
			names: { B: { name: "Zhang, San", screenName: "Zhang, San" } },
		});
	});

	it.each([
		[
			"the transcript changed",
			{
				version: "x2",
				speakers: [{ label: "B", name: null }],
				suggestions: [],
			},
		],
		[
			"somebody named the speaker meanwhile",
			{
				version: "x1",
				speakers: [{ label: "B", name: "李四" }],
				suggestions: [{ label: "B", candidates: ["张三"] }],
			},
		],
	])("names nobody when %s", async (_, now) => {
		pending = { suggestions: [suggestion], running: 0 };
		answers["/api/videos/v1/speakers"] = () => Response.json(now);
		await render();
		pending = { suggestions: [], running: 0 };
		await click("Yes");
		expect(sent).toEqual([]);
		expect(host.textContent).toContain("That recording changed");
		expect(host.textContent).not.toContain("Looks like");
	});

	it("rewrites the summary once the running one is finished", async () => {
		pending = { suggestions: [suggestion], running: 0 };
		answers["/api/videos/v1/speakers"] = () =>
			Response.json({
				version: "x1",
				speakers: [{ label: "B", name: null }],
				suggestions: [{ label: "B", candidates: ["张三"] }],
			});
		answers["PUT /api/videos/v1/speakers"] = () =>
			Response.json({ summary: "busy" });
		answers["POST /api/videos/v1/speakers"] = () =>
			Response.json({ summary: "updating" });
		await render();
		await click("Yes");
		expect(sent).toHaveLength(1);
		await act(() => vi.advanceTimersByTimeAsync(15_000));
		expect(sent.slice(1)).toEqual([
			{
				method: "POST",
				url: "/api/videos/v1/speakers",
				body: { update: "summary" },
			},
		]);
		await act(() => vi.advanceTimersByTimeAsync(60_000));
		expect(sent).toHaveLength(2);
	});

	it("says when the summary could not be rewritten", async () => {
		pending = { suggestions: [suggestion], running: 0 };
		answers["/api/videos/v1/speakers"] = () =>
			Response.json({
				version: "x1",
				speakers: [{ label: "B", name: null }],
				suggestions: [{ label: "B", candidates: ["张三"] }],
			});
		answers["PUT /api/videos/v1/speakers"] = () =>
			Response.json({ summary: "limited" });
		await render();
		await click("Yes");
		expect(host.textContent).toContain("its summary was not rewritten");
	});

	it("does not ask again after a no", async () => {
		pending = { suggestions: [suggestion], running: 0 };
		await render();
		await click("No");
		expect(sent).toEqual([
			{
				method: "POST",
				url: "/api/people/suggestions",
				body: { videoId: "v1", label: "B", name: "张三" },
			},
		]);
	});

	it("listens to the recordings, and follows along", async () => {
		await render();
		pending = { suggestions: [], running: 7 };
		await click("Recognise in recordings");
		expect(sent).toEqual([
			{ method: "POST", url: "/api/people/identify", body: null },
		]);
		expect(host.textContent).toContain("Listening to 7 recordings…");
		pending = { suggestions: [suggestion], running: 0 };
		await act(() => vi.advanceTimersByTimeAsync(5000));
		expect(host.textContent).not.toContain("Listening to");
		expect(host.textContent).toContain("Looks like 张三");
	});
});
