"use client";

import { Button, Input } from "@cap/ui";
import { useEffect, useId, useRef, useState } from "react";
import { useVoiceRecorder } from "@/app/s/[videoId]/_components/timeline/recording/useVoiceRecorder";
import { formatPlayerTime } from "@/lib/player-time";
import {
	SettingsCard,
	SettingsRow,
	SettingsSection,
} from "../../settings/organization/_components/settings-ui";
import { messageOf, send } from "../people";

const MIN_SECONDS = 15;
const MAX_MS = 60_000;

type Take = { file: File; url: string; seconds: number | null };

/** Adds the voice of somebody who may not be in any recording yet. */
export function AddVoice({
	names,
	onAdded,
}: {
	names: string[];
	onAdded: () => Promise<void>;
}) {
	const listId = useId();
	const fileInput = useRef<HTMLInputElement>(null);
	const [name, setName] = useState("");
	const [agreed, setAgreed] = useState(false);
	const [take, setTake] = useState<Take | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const keep = (file: File, seconds: number | null) =>
		setTake({ file, seconds, url: URL.createObjectURL(file) });
	const { phase, durationMs, start, stop } = useVoiceRecorder({
		selectedMicId: null,
		onFinish: ({ blob, durationSeconds }) =>
			keep(new File([blob], "voice", { type: blob.type }), durationSeconds),
	});
	useEffect(
		() => () => {
			if (take) URL.revokeObjectURL(take.url);
		},
		[take],
	);
	const recording = phase === "recording";
	useEffect(() => {
		if (recording && durationMs >= MAX_MS) void stop();
	}, [recording, durationMs, stop]);

	const tooShort =
		take !== null && take.seconds !== null && take.seconds < MIN_SECONDS;
	const ready = name.trim() && agreed && take && !tooShort && !recording;

	const add = async () => {
		if (!take) return;
		setBusy(true);
		setError(null);
		try {
			const form = new FormData();
			form.append("name", name.trim());
			form.append("agreed", "true");
			form.append("audio", take.file);
			await send("/api/people/voices", "POST", form);
			setName("");
			setAgreed(false);
			setTake(null);
			await onAdded();
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	};

	return (
		<SettingsSection title="Add a voice">
			<SettingsCard>
				<SettingsRow
					title="From a recording of one person"
					description="About 30 seconds of only them talking. The audio is deleted once it has been read; their voiceprint is stored encrypted in this Cap's own database, and only you can use it."
				>
					<div className="mt-4 flex flex-col gap-3">
						<Input
							aria-label="Whose voice"
							placeholder="Name"
							maxLength={80}
							list={listId}
							value={name}
							onChange={(event) => {
								setName(event.target.value);
								// It was this person who agreed, not the next one.
								setAgreed(false);
							}}
						/>
						<datalist id={listId}>
							{names.map((known) => (
								<option key={known} value={known} />
							))}
						</datalist>
						<div className="flex flex-wrap items-center gap-2">
							{recording ? (
								<Button
									type="button"
									size="xs"
									variant="dark"
									onClick={() => void stop()}
								>
									Stop · {formatPlayerTime(durationMs / 1000)}
								</Button>
							) : (
								<Button
									type="button"
									size="xs"
									variant="gray"
									disabled={
										busy || phase === "requesting" || phase === "processing"
									}
									onClick={() => {
										setTake(null);
										void start();
									}}
								>
									{take ? "Record again" : "Record"}
								</Button>
							)}
							<Button
								type="button"
								size="xs"
								variant="gray"
								disabled={busy || recording}
								onClick={() => fileInput.current?.click()}
							>
								Choose a file
							</Button>
							<input
								ref={fileInput}
								type="file"
								aria-label="Recording"
								accept="audio/*,video/mp4,video/webm,.m4a"
								className="hidden"
								onChange={(event) => {
									const file = event.target.files?.[0];
									if (file) keep(file, null);
									// Or choosing the same file again would change nothing.
									event.target.value = "";
								}}
							/>
							{take && take.seconds === null && (
								<span className="truncate text-xs text-gray-11">
									{take.file.name}
								</span>
							)}
						</div>
						{recording && (
							<p className="rounded-lg bg-gray-2 px-3 py-2 text-[13px] leading-6 text-gray-11">
								Talk about anything, or read this:
								<br />
								今天我想介绍一下最近在做的事情。我们先和客户聊清楚需求，再决定从哪里开始；做的过程中，每周都会一起看看进展，有问题当场解决。
								<br />
								Last month we moved to a new office near the river. In the
								morning I usually walk there, get a coffee on the way, and plan
								what I want to finish before lunch.
							</p>
						)}
						{take && (
							// biome-ignore lint/a11y/useMediaCaption: the speaker's own words, played back to them
							<audio src={take.url} controls className="h-9 w-full max-w-md" />
						)}
						{tooShort && (
							<p className="text-xs text-red-11">
								Talk for at least {MIN_SECONDS} seconds. About 30 is best.
							</p>
						)}
						{phase === "denied" && (
							<p role="alert" className="text-xs text-red-11">
								The microphone is not available. Allow it in the browser, or
								choose a file.
							</p>
						)}
						{phase === "error" && (
							<p role="alert" className="text-xs text-red-11">
								The recording failed. Try again.
							</p>
						)}
						<label className="flex items-center gap-2 text-[13px] text-gray-11">
							<input
								type="checkbox"
								checked={agreed}
								onChange={(event) => setAgreed(event.target.checked)}
							/>
							They agreed to have their voice remembered
						</label>
						{error && (
							<p role="alert" className="text-xs text-red-11">
								{error}
							</p>
						)}
						<Button
							type="button"
							size="sm"
							variant="dark"
							className="self-start"
							disabled={busy || !ready}
							onClick={() => void add()}
						>
							Add voice
						</Button>
					</div>
				</SettingsRow>
			</SettingsCard>
		</SettingsSection>
	);
}
