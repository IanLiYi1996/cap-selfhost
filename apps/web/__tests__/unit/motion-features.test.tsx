// @vitest-environment jsdom

import { AnimatePresence } from "motion/react";
import * as motion from "motion/react-m";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MotionFeatures } from "@/app/s/[videoId]/_components/MotionFeatures";

const engine = vi.hoisted(() => ({ wanted: Promise.withResolvers<void>() }));
vi.mock("@/app/s/[videoId]/_components/when-playable", () => ({
	whenPlayable: () => engine.wanted.promise,
}));

let root: Root;
let host: HTMLDivElement;
let open: (tab: string) => void;
let left: PromiseWithResolvers<void>;

function Tabs() {
	const [tab, setTab] = useState("Comments");
	open = setTab;
	return (
		<AnimatePresence initial={false} onExitComplete={() => left.resolve()}>
			<motion.div
				key={tab}
				initial={false}
				animate={{ opacity: 1 }}
				exit={{ opacity: 0 }}
				transition={{ duration: 0.01 }}
			>
				{tab}
			</motion.div>
		</AnimatePresence>
	);
}

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	engine.wanted = Promise.withResolvers();
	left = Promise.withResolvers();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	await act(async () =>
		root.render(
			<MotionFeatures>
				<Tabs />
			</MotionFeatures>,
		),
	);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

const arrive = async () => {
	engine.wanted.resolve();
	await vi.dynamicImportSettled();
};

it("closes a tab before the animation engine is here", async () => {
	await act(async () => open("Transcript"));
	expect(host.textContent).toBe("Transcript");
});

it("closes a tab when the engine arrives with the click", async () => {
	await act(async () => {
		await arrive();
		open("Transcript");
	});
	expect(host.textContent).toBe("Transcript");
});

it("animates a tab out once the engine is here", async () => {
	await act(arrive);
	await act(async () => open("Transcript"));
	expect(host.textContent).toBe("CommentsTranscript");
	await act(() => left.promise);
	expect(host.textContent).toBe("Transcript");
});
