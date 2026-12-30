// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SpeakerNames } from "@/app/s/[videoId]/_components/tabs/SpeakerNames";

let root: Root;
let host: HTMLDivElement;
let state: Record<string, unknown>;
let answers: Record<string, () => Response>;
let sent: { method: string; url: string; body: unknown }[];
const onSeek = vi.fn();
const onSaved = vi.fn();

const speaker = (label: string, share: number, name: string | null = null) => ({
	label,
	share,
	sampleAt: 12,
	name,
});
const likely = {
	label: "A",
	level: "likely",
	candidates: ["Zhang, San"],
	evidence: [{ kind: "screen", at: 65 }],
};

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	onSeek.mockReset();
	onSaved.mockReset();
	sent = [];
	state = {
		speakers: [speaker("A", 0.7), speaker("B", 0.3)],
		suggestions: [likely],
		participants: ["Li, Si"],
		people: ["王五"],
		status: "ready",
		canSuggest: true,
		voice: { available: true, remembered: [] },
		version: "v-1",
	};
	answers = {
		PUT: () => Response.json({ names: { A: "张三" }, summary: "updating" }),
		POST: () => Response.json({ status: "started" }),
	};
	vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
		const method = init?.method ?? "GET";
		sent.push({
			method,
			url,
			body: init?.body ? JSON.parse(String(init.body)) : null,
		});
		return answers[method]?.() ?? Response.json(state);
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

const render = () =>
	act(async () =>
		root.render(
			<SpeakerNames videoId="v1" onSeek={onSeek} onSaved={onSaved} />,
		),
	);
const button = (name: string | RegExp) =>
	[...host.querySelectorAll("button")].find((entry) =>
		typeof name === "string"
			? entry.textContent === name
			: name.test(entry.textContent ?? ""),
	);
const click = (name: string | RegExp) =>
	act(async () => {
		const target = button(name);
		if (!target) throw new Error(`No button ${name}: ${host.textContent}`);
		target.click();
	});
const field = (label: string) =>
	host.querySelector<HTMLInputElement>(
		`[aria-label="Name of speaker ${label}"]`,
	) as HTMLInputElement;
const type = (label: string, value: string) =>
	act(async () => {
		const input = field(label);
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
const SAVE = "Save and update summary";
const saved = () => sent.filter(({ method }) => method === "PUT").at(-1)?.body;
const body = (names: unknown) => ({ version: "v-1", names });

describe("suggestions", () => {
	it("change nothing until the owner agrees", async () => {
		await render();
		expect(host.textContent).toContain("Looks like Zhang, San");
		expect(field("A").value).toBe("");
		expect(button(SAVE)?.disabled).toBe(true);
		await click("Yes");
		expect(field("A").value).toBe("Zhang, San");
		await click(SAVE);
		expect(saved()).toEqual(
			body({ A: { name: "Zhang, San", screenName: "Zhang, San" } }),
		);
	});

	it("link the name on screen to the one typed instead", async () => {
		await render();
		await click("Yes");
		await type("A", "张三");
		expect(host.textContent).toContain('Same person as "Zhang, San" on screen');
		await act(async () =>
			host.querySelector<HTMLInputElement>("input[type=checkbox]")?.click(),
		);
		await click(SAVE);
		expect(saved()).toEqual(
			body({ A: { name: "张三", screenName: "Zhang, San" } }),
		);
	});

	it("are not tied to a name typed over them", async () => {
		await render();
		await click("Yes");
		await type("A", "李四");
		await click(SAVE);
		expect(saved()).toEqual(body({ A: { name: "李四" } }));
	});

	it("go away when refused", async () => {
		await render();
		await click("No");
		expect(host.textContent).not.toContain("Looks like");
	});

	it("say when they are unsure", async () => {
		state.suggestions = [
			{ ...likely, level: "maybe", candidates: ["甲", "乙"] },
		];
		await render();
		expect(host.textContent).toContain("Not sure. Could be 甲 or 乙");
		expect(button("Yes")).toBeUndefined();
	});

	it("show where they come from", async () => {
		await render();
		await click(/Highlighted on screen/);
		expect(onSeek).toHaveBeenLastCalledWith(65);
		await click("Listen");
		expect(onSeek).toHaveBeenLastCalledWith(12);
		expect(
			[...host.querySelectorAll("datalist option")].map((option) =>
				option.getAttribute("value"),
			),
		).toEqual(["Li, Si", "王五"]);
	});

	it("are waited for, then asked for no more", async () => {
		state.status = "running";
		state.suggestions = [];
		await render();
		await type("B", "李四");
		state = { ...state, status: "ready", suggestions: [likely] };
		await act(async () => vi.advanceTimersByTimeAsync(5000));
		expect(host.textContent).toContain("Looks like Zhang, San");
		expect(field("B").value).toBe("李四");
		const requests = sent.length;
		await act(async () => vi.advanceTimersByTimeAsync(60_000));
		expect(sent).toHaveLength(requests);
	});

	it("can be asked for on an older recording", async () => {
		state.status = "none";
		state.suggestions = [];
		await render();
		state = { ...state, status: "running" };
		await click("Suggest names");
		expect(sent.some(({ method }) => method === "POST")).toBe(true);
		expect(button("Suggest names")).toBeUndefined();
	});

	it("explain a failure and names lost to an edit", async () => {
		state.status = "failed";
		await render();
		expect(host.textContent).toContain(
			"Could not suggest names. You can still add them yourself.",
		);
		act(() => root.unmount());
		root = createRoot(host);
		state.status = "cleared";
		await render();
		expect(host.textContent).toContain(
			"Some names were removed after an edit because the speakers no longer matched. Please add them again.",
		);
	});
});

describe("saving", () => {
	it("warns who will see the names", async () => {
		await render();
		expect(host.textContent).toContain(
			"Anyone who can open this video will see these names.",
		);
	});

	it("removes a name that was emptied", async () => {
		state.speakers = [speaker("A", 0.7, "张三"), speaker("B", 0.3)];
		await render();
		await click(/^Speakers/);
		await type("A", "");
		await click(SAVE);
		expect(saved()).toEqual(body({ A: null }));
		expect(onSaved).toHaveBeenCalledTimes(1);
	});

	it.each([
		["updating", "Names saved. The summary is being rewritten."],
		[
			"kept",
			"Names saved. Your edited summary was kept, with the names in it updated.",
		],
		["unavailable", "Names saved."],
	])("says what happened to the summary: %s", async (summary, text) => {
		answers.PUT = () => Response.json({ names: {}, summary });
		await render();
		await type("A", "张三");
		await click(SAVE);
		expect(host.textContent).toContain(text);
		expect(button("Update summary")).toBeUndefined();
	});

	it.each(["busy", "limited"])(
		"lets the owner update the summary later: %s",
		async (summary) => {
			answers.PUT = () => Response.json({ names: {}, summary });
			await render();
			await type("A", "张三");
			await click(SAVE);
			expect(host.textContent).toContain(
				"Names saved. Update the summary when the current one is finished.",
			);
			answers.POST = () => Response.json({ summary: "limited" });
			await click("Update summary");
			expect(sent.filter(({ method }) => method === "POST").at(-1)).toEqual({
				method: "POST",
				url: "/api/videos/v1/speakers",
				body: { update: "summary" },
			});
			expect(host.textContent).toContain("The summary cannot be updated yet.");
			answers.POST = () => Response.json({ summary: "kept" });
			await click("Update summary");
			expect(host.textContent).toContain("Your edited summary was kept");
			expect(button("Update summary")).toBeUndefined();
		},
	);

	it("shows the speakers again when they changed meanwhile", async () => {
		await render();
		await type("A", "张三");
		answers.PUT = () => Response.json({ error: "x" }, { status: 409 });
		state = {
			...state,
			version: "v-2",
			speakers: [speaker("A", 0.2), speaker("C", 0.8)],
		};
		await click(SAVE);
		expect(host.textContent).toContain(
			"The transcript changed, so nothing was saved. Check who is who and try again.",
		);
		expect(field("A").value).toBe("");
		expect(field("C")).not.toBeNull();
	});

	it("keeps what was typed when it fails", async () => {
		answers.PUT = () =>
			Response.json({ error: "Enter a valid name." }, { status: 422 });
		await render();
		await type("A", "a:b");
		await click(SAVE);
		expect(host.textContent).toContain("Enter a valid name.");
		expect(field("A").value).toBe("a:b");
		expect(onSaved).not.toHaveBeenCalled();
	});
});

describe("the list", () => {
	it("folds away voices that hardly speak", async () => {
		state.speakers = [
			...[..."ABCDEF"].map((label) => speaker(label, 0.16)),
			speaker("G", 0.01),
			speaker("H", 0.01, "赵六"),
		];
		await render();
		await act(async () => {});
		if (!field("A")) await click(/^Speakers/);
		expect(field("G")).toBeNull();
		expect(field("H").value).toBe("赵六");
		await click("Show 1 more");
		expect(field("G")).not.toBeNull();
	});

	it("is absent without speakers or when it cannot be read", async () => {
		state.speakers = [];
		await render();
		expect(host.textContent).toBe("");
		act(() => root.unmount());
		root = createRoot(host);
		answers.GET = () => Response.json({ error: "x" }, { status: 500 });
		await render();
		expect(host.textContent).toBe("");
	});
});

describe("remembering voices", () => {
	const box = () => {
		const label = [...host.querySelectorAll("label")].find((entry) =>
			entry.textContent?.includes("Remember this voice"),
		);
		return label?.querySelector("input") ?? null;
	};
	const tick = () => act(async () => box()?.click());

	it("is offered only next to a name, unticked, and asks for consent", async () => {
		await render();
		expect(box()).toBeNull();
		await type("B", "李四");
		expect(box()?.checked).toBe(false);
		expect(host.textContent).not.toContain("Ask them first.");
		await tick();
		expect(host.textContent).toContain(
			"Ask them first. Their voiceprint is stored encrypted in this Cap's own database, and only you can use it.",
		);
		await click(SAVE);
		expect(saved()).toEqual({
			...body({ B: { name: "李四" } }),
			remember: { B: "李四" },
		});
	});

	it("can be saved on its own", async () => {
		state.speakers = [speaker("A", 1, "张三")];
		answers.PUT = () =>
			Response.json({ names: { A: "张三" }, summary: "unavailable" });
		await render();
		await click(/^Speakers/);
		expect(button(SAVE)?.disabled).toBe(true);
		await tick();
		await click(SAVE);
		expect(saved()).toEqual({ ...body({}), remember: { A: "张三" } });
		expect(box()?.checked).toBe(false);
		expect(host.textContent).toContain(
			"Saved. Adding their voice takes a few minutes.",
		);
	});

	it("does not carry over to another name", async () => {
		await render();
		await type("B", "李四");
		await tick();
		await type("B", "李四光");
		expect(box()?.checked).toBe(false);
	});

	it("is not asked again for somebody remembered", async () => {
		state.voice = { available: true, remembered: ["李四"] };
		await render();
		await type("B", "李四");
		expect(box()).toBeNull();
		expect(host.textContent).toContain("Voice remembered");
	});

	it("can try again while no voice was kept from this recording", async () => {
		state.speakers = [{ ...speaker("A", 1, "张三"), voice: "missing" }];
		state.voice = { available: true, remembered: ["张三"] };
		await render();
		await click(/^Speakers/);
		expect(host.textContent).toContain(
			"Voice remembered. Adding this recording can take a few minutes.",
		);
		await click("Try again");
		expect(sent.filter(({ method }) => method === "POST")).toEqual([
			{
				method: "POST",
				url: "/api/videos/v1/speakers",
				body: { update: "voices" },
			},
		]);
	});

	it("says when somebody speaks too briefly", async () => {
		state.speakers = [{ ...speaker("A", 1, "张三"), voice: "short" }];
		await render();
		await click(/^Speakers/);
		expect(box()).toBeNull();
		expect(host.textContent).toContain(
			"Speaks too briefly here to remember the voice",
		);
	});

	it("links no spelling that was only heard", async () => {
		state.suggestions = [
			{
				...likely,
				candidates: ["张三"],
				evidence: [{ kind: "voice", at: 65 }],
			},
		];
		await render();
		await click("Yes");
		await click(SAVE);
		expect(saved()).toEqual(body({ A: { name: "张三" } }));
	});

	it("is hidden where voices are unavailable", async () => {
		state.voice = { available: false, remembered: [] };
		await render();
		await type("B", "李四");
		expect(box()).toBeNull();
		expect(host.textContent).not.toMatch(/voice/i);
	});

	it("shows each kind of evidence once", async () => {
		state.suggestions = [
			{
				...likely,
				evidence: [
					{ kind: "screen", at: 65 },
					{ kind: "screen", at: 70 },
					{ kind: "voice", at: 754 },
				],
			},
		];
		await render();
		expect(host.textContent?.match(/Highlighted on screen/g)).toHaveLength(1);
		await click("Sounds similar · 12:34");
		expect(onSeek).toHaveBeenCalledWith(754);
	});
});
