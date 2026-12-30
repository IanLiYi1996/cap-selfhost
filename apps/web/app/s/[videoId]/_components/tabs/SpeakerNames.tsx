"use client";

import type { SpeakerSuggestion } from "@cap/database/schema";
import { ChevronDown, LoaderCircle } from "lucide-react";
import { useCallback, useEffect, useId, useState } from "react";
import { formatPlayerTime } from "@/lib/player-time";
import { sameName } from "@/lib/speakers/labels";

type Speaker = {
	label: string;
	share: number;
	sampleAt: number;
	name: string | null;
	/** `missing`: agreed to, but not kept from this recording yet. */
	voice?: "short" | "missing" | null;
};

type SpeakersState = {
	speakers: Speaker[];
	suggestions: SpeakerSuggestion[];
	participants: string[];
	people: string[];
	status: "none" | "running" | "ready" | "failed" | "cleared";
	canSuggest: boolean;
	/** Missing while a server from before voices still answers. */
	voice?: { available: boolean; remembered: string[] };
	version: string;
};

type SummaryResult = "updating" | "kept" | "busy" | "limited" | "unavailable";

const POLL_MS = 5000;
const FOLD_ABOVE = 6;
const FOLD_SHARE = 0.02;

const SAVED: Record<SummaryResult, string> = {
	updating: "Names saved. The summary is being rewritten.",
	kept: "Names saved. Your edited summary was kept, with the names in it updated.",
	busy: "Names saved. Update the summary when the current one is finished.",
	limited: "Names saved. Update the summary when the current one is finished.",
	unavailable: "Names saved.",
};
const EVIDENCE = {
	screen: "Highlighted on screen",
	conversation: "Mentioned in conversation",
	voice: "Sounds similar",
};
const STATUS_NOTES: Partial<Record<SpeakersState["status"], string>> = {
	failed: "Could not suggest names. You can still add them yourself.",
	cleared:
		"Some names were removed after an edit because the speakers no longer matched. Please add them again.",
};

const linkButton =
	"text-[11px] text-gray-10 underline underline-offset-2 transition-colors hover:text-gray-12";
const smallButton =
	"inline-flex h-6 items-center rounded-full border border-gray-4 bg-gray-1 px-2.5 text-[11px] font-medium text-gray-12 transition hover:bg-gray-3 disabled:cursor-not-allowed disabled:opacity-50";

const CHANGED =
	"The transcript changed, so nothing was saved. Check who is who and try again.";

class ChangedError extends Error {}

async function send(url: string, method: string, body?: unknown) {
	const response = await fetch(url, {
		method,
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const answer = await response.json().catch(() => null);
	if (response.status === 409) throw new ChangedError(CHANGED);
	if (!response.ok) throw new Error(answer?.error ?? "Something went wrong.");
	return answer;
}

const messageOf = (error: unknown) =>
	error instanceof Error ? error.message : "Something went wrong.";

function Suggestion({
	suggestion,
	onAccept,
	onRefuse,
	onSeek,
}: {
	suggestion: SpeakerSuggestion;
	onAccept: (name: string, onScreen: boolean) => void;
	onRefuse: () => void;
	onSeek?: (time: number) => void;
}) {
	const { level, candidates, evidence } = suggestion;
	const [first] = candidates;
	const sources = evidence.filter(
		({ kind }, i) => evidence.findIndex((entry) => entry.kind === kind) === i,
	);
	if (!first) return null;
	return (
		<div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-gray-11">
			<span>
				{level === "likely"
					? `Looks like ${first}`
					: `Not sure. Could be ${candidates.join(" or ")}`}
			</span>
			{level === "likely" && (
				<>
					<button
						type="button"
						className={smallButton}
						onClick={() =>
							onAccept(
								first,
								evidence.some(({ kind }) => kind === "screen"),
							)
						}
					>
						Yes
					</button>
					<button type="button" className={smallButton} onClick={onRefuse}>
						No
					</button>
				</>
			)}
			{sources.map((source) => (
				<button
					key={source.kind}
					type="button"
					className={linkButton}
					onClick={() => onSeek?.(source.at)}
				>
					{EVIDENCE[source.kind]} · {formatPlayerTime(source.at)}
				</button>
			))}
		</div>
	);
}

function VoiceChoice({
	voice,
	remembered,
	saved,
	checked,
	busy,
	onChange,
	onRetry,
}: {
	voice: Speaker["voice"];
	remembered: boolean;
	saved: boolean;
	checked: boolean;
	busy: boolean;
	onChange: (checked: boolean) => void;
	onRetry: () => void;
}) {
	const line = "text-[11px] text-gray-10";
	if (voice === "short") {
		return (
			<p className={line}>
				{remembered
					? "Voice remembered. Speaks too briefly here to add this recording."
					: "Speaks too briefly here to remember the voice"}
			</p>
		);
	}
	if (remembered && saved && voice === "missing") {
		return (
			<p className={line}>
				Voice remembered. Adding this recording can take a few minutes.{" "}
				<button
					type="button"
					className={linkButton}
					disabled={busy}
					onClick={onRetry}
				>
					Try again
				</button>
			</p>
		);
	}
	if (remembered) return <p className={line}>Voice remembered</p>;
	return (
		<label className="flex items-center gap-1.5 self-start text-[11px] text-gray-11">
			<input
				type="checkbox"
				checked={checked}
				onChange={(event) => onChange(event.target.checked)}
			/>
			Remember this voice
		</label>
	);
}

/** Lets a video's owner say who its speakers are. Nothing applies unsaved. */
export function SpeakerNames({
	videoId,
	onSeek,
	onSaved,
}: {
	videoId: string;
	onSeek?: (time: number) => void;
	onSaved: () => void;
}) {
	const url = `/api/videos/${videoId}/speakers`;
	const listId = useId();
	const [state, setState] = useState<SpeakersState | null>(null);
	const [drafts, setDrafts] = useState<Record<string, string>>({});
	const [accepted, setAccepted] = useState<Record<string, string>>({});
	const [linked, setLinked] = useState<string[]>([]);
	const [refused, setRefused] = useState<string[]>([]);
	const [remember, setRemember] = useState<string[]>([]);
	const [open, setOpen] = useState<boolean | null>(null);
	const [showAll, setShowAll] = useState(false);
	const [busy, setBusy] = useState(false);
	const [note, setNote] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [canUpdateSummary, setCanUpdateSummary] = useState(false);

	const load = useCallback(
		() =>
			send(url, "GET").then(
				(next: SpeakersState) => setState(next),
				() => {},
			),
		[url],
	);
	useEffect(() => {
		void load();
	}, [load]);
	useEffect(() => {
		if (state?.status !== "running") return;
		const timer = setTimeout(() => void load(), POLL_MS);
		return () => clearTimeout(timer);
	}, [state, load]);

	if (!state || state.speakers.length === 0) return null;
	const { speakers, suggestions, participants, people, status } = state;

	const draftOf = ({ label, name }: Speaker) => drafts[label] ?? name ?? "";
	const changed = speakers.filter(
		(speaker) => draftOf(speaker).trim() !== (speaker.name ?? ""),
	);
	const isOpen = open ?? !speakers.some(({ name }) => name);
	const folded =
		showAll || speakers.length <= FOLD_ABOVE
			? []
			: speakers.filter(({ share, name }) => share < FOLD_SHARE && !name);
	const statusNote = STATUS_NOTES[status];

	const edit = (label: string, value: string) => {
		setDrafts((current) => ({ ...current, [label]: value }));
		// Consent was given for the person named before.
		setRemember((current) => current.filter((entry) => entry !== label));
		// Starting over means the suggestion was not this person after all.
		if (!value.trim()) {
			setAccepted(({ [label]: _, ...rest }) => rest);
		}
	};
	const reset = () => {
		setDrafts({});
		setAccepted({});
		setLinked([]);
		setRefused([]);
		setRemember([]);
	};
	/** The name on screen, once the owner said it is this person. */
	const screenNameOf = (speaker: Speaker) => {
		const screenName = accepted[speaker.label];
		return screenName === draftOf(speaker).trim() ||
			linked.includes(speaker.label)
			? screenName
			: undefined;
	};
	const act = async (run: () => Promise<void>) => {
		setBusy(true);
		setError(null);
		try {
			await run();
		} catch (failure) {
			setError(messageOf(failure));
			// What was typed belonged to the speakers as they were.
			if (failure instanceof ChangedError) {
				reset();
				await load();
			}
		} finally {
			setBusy(false);
		}
	};
	const save = () =>
		act(async () => {
			const { summary } = (await send(url, "PUT", {
				version: state.version,
				names: Object.fromEntries(
					changed.map((speaker) => {
						const name = draftOf(speaker).trim();
						const screenName = screenNameOf(speaker);
						return [
							speaker.label,
							name ? { name, ...(screenName ? { screenName } : {}) } : null,
						];
					}),
				),
				...(remember.length > 0
					? {
							remember: Object.fromEntries(
								speakers
									.filter(({ label }) => remember.includes(label))
									.map((speaker) => [speaker.label, draftOf(speaker).trim()]),
							),
						}
					: {}),
			})) as { summary: SummaryResult };
			setNote(
				changed.length > 0
					? SAVED[summary]
					: "Saved. Adding their voice takes a few minutes.",
			);
			setCanUpdateSummary(summary === "busy" || summary === "limited");
			await load();
			reset();
			onSaved();
		});
	const suggest = () =>
		act(async () => {
			await send(url, "POST");
			await load();
		});
	const sampleAgain = () =>
		act(async () => {
			await send(url, "POST", { update: "voices" });
			await load();
		});
	const updateSummary = () =>
		act(async () => {
			const { summary } = (await send(url, "POST", {
				update: "summary",
			})) as { summary: SummaryResult };
			if (summary === "busy" || summary === "limited") {
				throw new Error("The summary cannot be updated yet. Try again later.");
			}
			setNote(SAVED[summary]);
			setCanUpdateSummary(false);
			onSaved();
		});

	return (
		<section className="flex max-h-[60%] flex-none flex-col border-b border-gray-3">
			<button
				type="button"
				aria-expanded={isOpen}
				onClick={() => setOpen(!isOpen)}
				className="flex flex-none items-center gap-1.5 px-4 py-2.5 text-left text-xs font-medium text-gray-12"
			>
				Speakers
				<span className="font-normal text-gray-9">
					{speakers.filter(({ name }) => name).length}/{speakers.length} named
				</span>
				<ChevronDown
					className={`ml-auto size-3 text-gray-9 transition-transform ${isOpen ? "rotate-180" : ""}`}
				/>
			</button>
			{isOpen && (
				// The rows sit in a block of their own: as direct flex children they
				// would be squeezed into each other instead of scrolling.
				<div className="min-h-0 flex-1 overflow-y-auto">
					<div className="flex flex-col gap-3 px-4 pb-3 pt-1">
						<datalist id={listId}>
							{[...new Set([...participants, ...people])].map((name) => (
								<option key={name} value={name} />
							))}
						</datalist>
						{statusNote && (
							<p className="text-[11px] text-gray-10">{statusNote}</p>
						)}
						{speakers
							.filter((speaker) => !folded.includes(speaker))
							.map((speaker) => {
								const { label, share, sampleAt } = speaker;
								const suggestion = suggestions.find(
									(entry) => entry.label === label,
								);
								return (
									<div key={label} className="flex flex-col gap-1.5">
										<div className="flex items-center gap-2 text-xs text-gray-12">
											<span className="w-14 flex-none">
												{label}{" "}
												<span className="text-gray-9">
													{Math.round(share * 100)}%
												</span>
											</span>
											<input
												aria-label={`Name of speaker ${label}`}
												placeholder="Add a name"
												list={listId}
												maxLength={80}
												value={draftOf(speaker)}
												onChange={(event) => edit(label, event.target.value)}
												className="h-7 min-w-0 flex-1 rounded-lg border border-gray-4 bg-gray-1 px-2 text-xs text-gray-12 placeholder:text-gray-8 focus:border-gray-7 focus:outline-none"
											/>
											<button
												type="button"
												className={linkButton}
												onClick={() => onSeek?.(sampleAt)}
											>
												Listen
											</button>
										</div>
										{accepted[label] &&
											accepted[label] !== draftOf(speaker).trim() && (
												<label className="flex items-center gap-1.5 text-[11px] text-gray-11">
													<input
														type="checkbox"
														checked={linked.includes(label)}
														onChange={(event) =>
															setLinked((current) =>
																event.target.checked
																	? [...current, label]
																	: current.filter((entry) => entry !== label),
															)
														}
													/>
													Same person as "{accepted[label]}" on screen
												</label>
											)}
										{state.voice?.available && draftOf(speaker).trim() && (
											<VoiceChoice
												voice={speaker.voice}
												remembered={state.voice.remembered.some((name) =>
													sameName(name, draftOf(speaker)),
												)}
												saved={draftOf(speaker).trim() === speaker.name}
												checked={remember.includes(label)}
												busy={busy}
												onChange={(checked) =>
													setRemember((current) =>
														checked
															? [...current, label]
															: current.filter((entry) => entry !== label),
													)
												}
												onRetry={sampleAgain}
											/>
										)}
										{suggestion &&
											!draftOf(speaker) &&
											!refused.includes(label) && (
												<Suggestion
													suggestion={suggestion}
													onSeek={onSeek}
													onAccept={(name, onScreen) => {
														edit(label, name);
														if (!onScreen) return;
														setAccepted((current) => ({
															...current,
															[label]: name,
														}));
													}}
													onRefuse={() =>
														setRefused((current) => [...current, label])
													}
												/>
											)}
									</div>
								);
							})}
						{folded.length > 0 && (
							<button
								type="button"
								className={`${linkButton} self-start`}
								onClick={() => setShowAll(true)}
							>
								Show {folded.length} more
							</button>
						)}
					</div>
				</div>
			)}
			{isOpen && (
				<div className="flex flex-none flex-col gap-2 border-t border-gray-3 px-4 py-2.5">
					{status === "running" && (
						<p className="flex items-center gap-1.5 text-[11px] text-gray-10">
							<LoaderCircle className="size-3 animate-spin" />
							Looking for names…
						</p>
					)}
					<p className="text-[11px] text-gray-9">
						Anyone who can open this video will see these names.
					</p>
					{remember.length > 0 && (
						<p className="text-[11px] text-gray-11">
							Ask them first. Their voiceprint is stored encrypted in this Cap's
							own database, and only you can use it.
						</p>
					)}
					{note && <p className="text-[11px] text-gray-11">{note}</p>}
					{error && (
						<p role="alert" className="text-[11px] text-red-11">
							{error}
						</p>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<button
							type="button"
							className={smallButton}
							disabled={busy || (changed.length === 0 && remember.length === 0)}
							onClick={save}
						>
							Save and update summary
						</button>
						{canUpdateSummary && (
							<button
								type="button"
								className={smallButton}
								disabled={busy}
								onClick={updateSummary}
							>
								Update summary
							</button>
						)}
						{state.canSuggest && status !== "running" && (
							<button
								type="button"
								className={smallButton}
								disabled={busy}
								onClick={suggest}
							>
								Suggest names
							</button>
						)}
					</div>
				</div>
			)}
		</section>
	);
}
