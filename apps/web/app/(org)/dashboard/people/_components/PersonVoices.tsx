"use client";

import { Button } from "@cap/ui";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import type { RecordedVoice } from "@/lib/speakers/voice-store";
import { formatDate, messageOf, type Person, send } from "../people";

type Recorded = Omit<RecordedVoice, "recordedAt"> & { recordedAt: string };

/** Every voice kept of one person, to check and remove one by one. */
export function PersonVoices({
	person,
	onChanged,
}: {
	person: Person;
	onChanged: () => Promise<void>;
}) {
	const url = `/api/people/${person.id}/voices`;
	const [recorded, setRecorded] = useState<Recorded[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const load = useCallback(
		() =>
			send<{ voices: Recorded[] }>(url).then(
				({ voices }) => setRecorded(voices),
				(failure: unknown) => setError(messageOf(failure)),
			),
		[url],
	);
	useEffect(() => {
		void load();
	}, [load]);

	const remove = async (voice: object) => {
		setBusy(true);
		setError(null);
		try {
			await send(url, "DELETE", voice);
			await Promise.all([load(), onChanged()]);
		} catch (failure) {
			setError(messageOf(failure));
		} finally {
			setBusy(false);
		}
	};
	const removeButton = (voice: object) => (
		<Button
			type="button"
			size="xs"
			variant="gray"
			disabled={busy}
			onClick={() => remove(voice)}
		>
			Remove
		</Button>
	);
	const row = "flex items-center justify-between gap-3 text-xs text-gray-11";
	const files = person.uploads.filter(({ status }) => status === "ready");

	return (
		<div className="flex w-full flex-col gap-2 rounded-lg bg-gray-2 px-3 py-2.5">
			{recorded?.length === 0 && files.length === 0 && (
				<p className="text-xs text-gray-10">No voice kept.</p>
			)}
			{recorded?.map(({ videoId, label, title, recordedAt }) => (
				<div key={`${videoId}/${label}`} className={row}>
					<span className="min-w-0 truncate">
						<Link
							href={`/s/${videoId}`}
							target="_blank"
							className="underline underline-offset-2 hover:text-gray-12"
						>
							{title}
						</Link>{" "}
						· {formatDate(recordedAt)}
					</span>
					{removeButton({ videoId, label })}
				</div>
			))}
			{files.map(({ id, createdAt }) => (
				<div key={id} className={row}>
					<span>Added on {formatDate(createdAt)}</span>
					{removeButton({ uploadId: id })}
				</div>
			))}
			{error && (
				<p role="alert" className="text-xs text-red-11">
					{error}
				</p>
			)}
		</div>
	);
}
