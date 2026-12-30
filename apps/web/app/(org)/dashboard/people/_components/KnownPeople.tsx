"use client";

import { Button, Input } from "@cap/ui";
import { Users, X } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { ConfirmationDialog } from "@/app/(org)/dashboard/_components/ConfirmationDialog";
import {
	SettingsCard,
	SettingsRow,
	SettingsSection,
} from "../../settings/organization/_components/settings-ui";
import { count, formatDate, messageOf, type Person, send } from "../people";
import { PersonVoices } from "./PersonVoices";

type Pending =
	| { action: "delete"; person: Person }
	| { action: "forget"; person: Person }
	| { action: "merge"; person: Person; into: Person };

const heardIn = ({ meetings, lastSeenAt, voices, uploads }: Person) => {
	const files = uploads.filter(({ status }) => status === "ready").length;
	const sources = [
		...(voices > 0 ? [count(voices, "recording")] : []),
		...(files > 0 ? [count(files, "file")] : []),
	];
	return [
		count(meetings, "recording"),
		...(lastSeenAt ? [`last on ${formatDate(lastSeenAt)}`] : []),
		sources.length > 0 ? `Voice from ${sources.join(" and ")}` : "No voice yet",
	].join(" · ");
};

const FAILED: Record<
	NonNullable<Person["uploads"][number]["reason"]>,
	string
> = {
	short:
		"The added voice was not kept: too little speech. Use about 30 seconds of only them talking.",
	mixed:
		"The added voice was not kept: More than one person seems to speak. Use a recording of only them.",
	unreadable: "The added voice was not kept: the file has no sound to read.",
	error: "The added voice could not be read. Try adding it again.",
};

const DIALOGS: Record<
	Pending["action"],
	{ title: string; label: string; describe: (pending: Pending) => string }
> = {
	delete: {
		title: "Delete person",
		label: "Delete",
		describe: ({ person }) =>
			`Transcripts will show ${person.name} as "Speaker A" again. Summaries already written keep the name.`,
	},
	forget: {
		title: "Forget voice",
		label: "Forget",
		describe: () => "Forget this voice? The name stays.",
	},
	merge: {
		title: "Merge people",
		label: "Merge",
		describe: (pending) =>
			pending.action === "merge"
				? `${pending.person.name} will be shown as ${pending.into.name} in every recording. This cannot be undone.`
				: "",
	},
};

const change = (id: string, method: string, body?: unknown) =>
	send(`/api/people/${id}`, method, body);

export function KnownPeople({
	people,
	loadFailed,
	onChanged,
}: {
	people: Person[] | null;
	loadFailed: boolean;
	onChanged: () => Promise<void>;
}) {
	const [opened, setOpened] = useState<string | null>(null);
	const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(
		null,
	);
	const [pending, setPending] = useState<Pending | null>(null);
	const [busy, setBusy] = useState(false);

	const run = async (request: () => Promise<unknown>, done: string) => {
		setBusy(true);
		try {
			await request();
			setRenaming(null);
			setPending(null);
			toast.success(done);
			await onChanged();
		} catch (error) {
			toast.error(messageOf(error));
		} finally {
			setBusy(false);
		}
	};

	const confirm = () => {
		if (!pending) return;
		const { person } = pending;
		if (pending.action === "delete") {
			void run(() => change(person.id, "DELETE"), `${person.name} deleted`);
		} else if (pending.action === "forget") {
			void run(
				() => change(person.id, "PATCH", { forgetVoice: true }),
				"Voice forgotten",
			);
		} else {
			const { id } = pending.into;
			void run(
				() => change(person.id, "PATCH", { mergeInto: id }),
				"People merged",
			);
		}
	};

	const dialog = DIALOGS[pending?.action ?? "delete"];

	return (
		<SettingsSection title="People">
			<SettingsCard>
				<SettingsRow
					title="Speakers in your recordings"
					description="Only you see this list. Renaming updates transcripts, not summaries that were already written."
				/>
				{loadFailed && (
					<p className="px-4 py-3.5 text-sm text-red-11 sm:px-5">
						The people you've named could not be loaded. Refresh the page to try
						again.
					</p>
				)}
				{!loadFailed && people?.length === 0 && (
					<p className="px-4 py-3.5 text-sm text-gray-10 sm:px-5">
						No one yet. Add a voice, or name speakers on a recording's
						Transcript tab.
					</p>
				)}
				{people?.map((person) => (
					<div
						key={person.id}
						className="flex flex-col gap-2 px-4 py-3 sm:px-5 md:flex-row md:flex-wrap md:items-center md:justify-between"
					>
						{renaming?.id === person.id ? (
							<div className="flex flex-1 items-center gap-2">
								<Input
									aria-label="New name"
									maxLength={80}
									value={renaming.name}
									onChange={(event) =>
										setRenaming({ id: person.id, name: event.target.value })
									}
								/>
								<Button
									type="button"
									size="xs"
									variant="dark"
									disabled={busy || !renaming.name.trim()}
									onClick={() =>
										run(
											() =>
												change(person.id, "PATCH", {
													name: renaming.name.trim(),
												}),
											"Name changed",
										)
									}
								>
									Save
								</Button>
								<Button
									type="button"
									size="xs"
									variant="gray"
									onClick={() => setRenaming(null)}
								>
									Cancel
								</Button>
							</div>
						) : (
							<>
								<div className="min-w-0">
									<p className="truncate text-sm font-medium text-gray-12">
										{person.name}
									</p>
									<p className="truncate text-xs text-gray-10">
										{heardIn(person)}
									</p>
									{person.aliases
										.filter((alias) => alias !== person.name)
										.map((alias) => (
											<span
												key={alias}
												className="mr-1.5 mt-1 inline-flex items-center gap-1 rounded-full bg-gray-3 px-2 py-0.5 text-[11px] text-gray-11"
											>
												{alias}
												<button
													type="button"
													aria-label={`Forget the spelling ${alias}`}
													title="Forget this spelling"
													disabled={busy}
													onClick={() =>
														run(
															() =>
																change(person.id, "PATCH", {
																	removeAlias: alias,
																}),
															"Spelling forgotten",
														)
													}
													className="text-gray-9 transition-colors hover:text-gray-12"
												>
													<X className="size-3" />
												</button>
											</span>
										))}
								</div>
								<div className="flex flex-none flex-wrap items-center gap-2">
									{(person.voices > 0 ||
										person.uploads.some(
											({ status }) => status === "ready",
										)) && (
										<Button
											type="button"
											size="xs"
											variant="gray"
											aria-expanded={opened === person.id}
											onClick={() =>
												setOpened(opened === person.id ? null : person.id)
											}
										>
											Voices
										</Button>
									)}
									{people.length > 1 && (
										<select
											aria-label={`Merge ${person.name} into`}
											value=""
											disabled={busy}
											onChange={(event) => {
												const into = people.find(
													({ id }) => id === event.target.value,
												);
												if (into) setPending({ action: "merge", person, into });
											}}
											className="h-8 max-w-32 rounded-lg border border-gray-4 bg-gray-1 px-2 text-xs text-gray-12"
										>
											<option value="">Merge into…</option>
											{people
												.filter(({ id }) => id !== person.id)
												.map(({ id, name }) => (
													<option key={id} value={id}>
														{name}
													</option>
												))}
										</select>
									)}
									<Button
										type="button"
										size="xs"
										variant="gray"
										onClick={() =>
											setRenaming({ id: person.id, name: person.name })
										}
									>
										Rename
									</Button>
									{person.remembered && (
										<Button
											type="button"
											size="xs"
											variant="gray"
											onClick={() => setPending({ action: "forget", person })}
										>
											Forget voice
										</Button>
									)}
									<Button
										type="button"
										size="xs"
										variant="gray"
										onClick={() => setPending({ action: "delete", person })}
									>
										Delete
									</Button>
								</div>
								{person.uploads
									.filter(({ status }) => status !== "ready")
									.map(({ id, status, reason }) => (
										<div
											key={id}
											className="flex w-full items-center justify-between gap-3 text-xs text-gray-11"
										>
											{status === "processing" ? (
												"Listening to the added voice…"
											) : (
												<>
													<span className="text-red-11">
														{FAILED[reason ?? "error"]}
													</span>
													<Button
														type="button"
														size="xs"
														variant="gray"
														disabled={busy}
														onClick={() =>
															run(
																() =>
																	change(`${person.id}/voices`, "DELETE", {
																		uploadId: id,
																	}),
																"Dismissed",
															)
														}
													>
														Dismiss
													</Button>
												</>
											)}
										</div>
									))}
								{opened === person.id && (
									<PersonVoices person={person} onChanged={onChanged} />
								)}
							</>
						)}
					</div>
				))}
			</SettingsCard>
			<ConfirmationDialog
				open={pending !== null}
				icon={<Users className="size-4" />}
				title={dialog.title}
				description={pending ? dialog.describe(pending) : ""}
				confirmLabel={dialog.label}
				confirmVariant="destructive"
				loading={busy}
				onConfirm={confirm}
				onCancel={() => setPending(null)}
			/>
		</SettingsSection>
	);
}
