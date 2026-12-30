"use client";

import { useCallback, useEffect, useState } from "react";
import { AddVoice } from "./_components/AddVoice";
import { KnownPeople } from "./_components/KnownPeople";
import { Suggestions } from "./_components/Suggestions";
import { type Pending, type Person, send } from "./people";

const POLL_MS = 5000;

/** Everyone the user has named, how they sound, and where else they are. */
export function PeopleClient() {
	const [people, setPeople] = useState<Person[] | null>(null);
	const [voicesAvailable, setVoicesAvailable] = useState(false);
	const [found, setFound] = useState<{
		suggestions: Pending[];
		running: number;
	}>({ suggestions: [], running: 0 });
	const [loadFailed, setLoadFailed] = useState(false);

	const load = useCallback(async () => {
		try {
			const [known, waiting] = await Promise.all([
				send<{ people: Person[]; voicesAvailable: boolean }>("/api/people"),
				send<typeof found>("/api/people/suggestions"),
			]);
			setPeople(known.people);
			setVoicesAvailable(known.voicesAvailable);
			setFound(waiting);
			setLoadFailed(false);
		} catch {
			setLoadFailed(true);
		}
	}, []);
	useEffect(() => {
		void load();
	}, [load]);

	const busy =
		found.running > 0 ||
		people?.some(({ uploads }) =>
			uploads.some(({ status }) => status === "processing"),
		);
	useEffect(() => {
		if (!busy) return;
		const timer = setInterval(() => void load(), POLL_MS);
		return () => clearInterval(timer);
	}, [busy, load]);

	return (
		<div className="mx-auto flex w-full max-w-4xl flex-col gap-10">
			<Suggestions
				suggestions={found.suggestions}
				running={found.running}
				canListen={voicesAvailable}
				hasVoices={
					people?.some(
						({ voices, uploads }) =>
							voices > 0 || uploads.some(({ status }) => status === "ready"),
					) ?? false
				}
				onChanged={load}
			/>
			{voicesAvailable && (
				<AddVoice
					names={people?.map(({ name }) => name) ?? []}
					onAdded={load}
				/>
			)}
			<KnownPeople people={people} loadFailed={loadFailed} onChanged={load} />
		</div>
	);
}
