"use client";

import { Button } from "@cap/ui";
import { LoaderCircle } from "lucide-react";
import Link from "next/link";
import { useEffect, useState } from "react";
import { formatPlayerTime } from "@/lib/player-time";
import {
	SettingsCard,
	SettingsRow,
	SettingsSection,
} from "../../settings/organization/_components/settings-ui";
import { count, formatDate, messageOf, type Pending, send } from "../people";

const EVIDENCE: Record<Pending["kind"], string> = {
	screen: "Highlighted on screen",
	conversation: "Mentioned in conversation",
	voice: "Sounds similar",
};

const RETRY_MS = 15_000;
const CHANGED =
	"That recording changed, so nobody was named. The list is up to date again.";
const NOT_REWRITTEN =
	"The name is saved, but its summary was not rewritten: too many were in the last hour.";

type Summary = { summary?: string };
type Recording = {
	version: string;
	speakers: { label: string; name: string | null }[];
	suggestions: { label: string; candidates: string[] }[];
};

const keyOf = ({ videoId, label }: Pending) => `${videoId}/${label}`;

export function Suggestions({
	suggestions,
	running,
	canListen,
	hasVoices,
	onChanged,
}: {
	suggestions: Pending[];
	running: number;
	canListen: boolean;
	hasVoices: boolean;
	onChanged: () => Promise<void>;
}) {
	const [busy, setBusy] = useState<string | null>(null);
	const [note, setNote] = useState<{ text: string; failed?: boolean } | null>(
		null,
	);

	// Recordings whose summary was being written when a name was added.
	const [waiting, setWaiting] = useState<string[]>([]);
	useEffect(() => {
		const [videoId] = waiting;
		if (!videoId) return;
		const timer = setTimeout(async () => {
			const { summary } = await send<Summary>(
				`/api/videos/${videoId}/speakers`,
				"POST",
				{ update: "summary" },
			).catch((): Summary => ({ summary: "busy" }));
			if (summary === "limited") setNote({ text: NOT_REWRITTEN });
			setWaiting(([, ...others]) =>
				summary === "busy" ? [...others, videoId] : others,
			);
		}, RETRY_MS);
		return () => clearTimeout(timer);
	}, [waiting]);

	const act = async (key: string, run: () => Promise<string | null>) => {
		setBusy(key);
		setNote(null);
		try {
			const text = await run();
			if (text) setNote({ text });
		} catch (error) {
			setNote({ text: messageOf(error), failed: true });
		} finally {
			await onChanged();
			setBusy(null);
		}
	};
	const listen = () =>
		act("listen", async () => {
			const { started } = await send<{ started?: number | null }>(
				"/api/people/identify",
				"POST",
			);
			return started === 0 ? "There are no recordings to listen to." : null;
		});
	const agree = (suggestion: Pending) =>
		act(keyOf(suggestion), async () => {
			const { videoId, label, name, kind } = suggestion;
			const url = `/api/videos/${videoId}/speakers`;
			// This list may be old. Suggestions go when a transcript changes, so
			// one that is still there belongs to the labels as they are now.
			const now = await send<Recording>(url);
			const holds =
				now.suggestions.some(
					(entry) => entry.label === label && entry.candidates.includes(name),
				) && now.speakers.some((entry) => entry.label === label && !entry.name);
			if (!holds) return CHANGED;
			const { summary } = await send<Summary>(url, "PUT", {
				version: now.version,
				names: {
					[label]: { name, ...(kind === "screen" ? { screenName: name } : {}) },
				},
			});
			if (summary === "busy") {
				setWaiting((current) => [...new Set([...current, videoId])]);
			}
			return summary === "limited" ? NOT_REWRITTEN : null;
		});
	const refuse = (suggestion: Pending) =>
		act(keyOf(suggestion), async () => {
			const { videoId, label, name } = suggestion;
			await send("/api/people/suggestions", "POST", { videoId, label, name });
			return null;
		});

	return (
		<SettingsSection
			title="To confirm"
			action={
				canListen && (
					<Button
						type="button"
						size="xs"
						variant="gray"
						disabled={busy !== null || running > 0 || !hasVoices}
						onClick={listen}
					>
						Recognise in recordings
					</Button>
				)
			}
		>
			<SettingsCard>
				<SettingsRow
					title="Who this could be"
					description="Yes puts the name on that recording, where everyone who can open it sees it, and rewrites its summary."
				/>
				{running > 0 && (
					<p className="flex items-center gap-2 px-4 py-3.5 text-sm text-gray-10 sm:px-5">
						<LoaderCircle className="size-4 animate-spin" />
						Listening to {count(running, "recording")}…
					</p>
				)}
				{note && (
					<p
						role={note.failed ? "alert" : undefined}
						className={`px-4 py-3.5 text-sm sm:px-5 ${note.failed ? "text-red-11" : "text-gray-10"}`}
					>
						{note.text}
					</p>
				)}
				{suggestions.length === 0 && running === 0 && (
					<p className="px-4 py-3.5 text-sm text-gray-10 sm:px-5">
						Nothing to confirm.
					</p>
				)}
				{suggestions.map((suggestion) => (
					<div
						key={keyOf(suggestion)}
						className="flex flex-col gap-2 px-4 py-3 sm:px-5 md:flex-row md:items-center md:justify-between"
					>
						<div className="min-w-0">
							<p className="truncate text-sm font-medium text-gray-12">
								Looks like {suggestion.name}
							</p>
							<p className="truncate text-xs text-gray-10">
								{EVIDENCE[suggestion.kind]} · {suggestion.title} ·{" "}
								{formatDate(suggestion.recordedAt)}
							</p>
						</div>
						<div className="flex flex-none items-center gap-2">
							<Link
								href={`/s/${suggestion.videoId}?t=${Math.floor(suggestion.at)}`}
								target="_blank"
								className="mr-1 text-xs text-gray-11 underline underline-offset-2 hover:text-gray-12"
							>
								Listen · {formatPlayerTime(suggestion.at)}
							</Link>
							<Button
								type="button"
								size="xs"
								variant="dark"
								disabled={busy !== null}
								onClick={() => agree(suggestion)}
							>
								Yes
							</Button>
							<Button
								type="button"
								size="xs"
								variant="gray"
								disabled={busy !== null}
								onClick={() => refuse(suggestion)}
							>
								No
							</Button>
						</div>
					</div>
				))}
			</SettingsCard>
		</SettingsSection>
	);
}
