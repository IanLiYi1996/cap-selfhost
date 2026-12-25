"use client";

import { Button } from "@cap/ui";
import { useMemo, useState } from "react";
import { toast } from "sonner";
import {
	type CorrectionProblem,
	MAX_CORRECTIONS,
	parseCorrections,
} from "@/lib/transcript-corrections";
import {
	SettingsCard,
	SettingsNotice,
	SettingsRow,
	SettingsSection,
} from "../_components/settings-ui";

const ENDPOINT = "/api/organization/transcription-vocabulary";

const PLACEHOLDER = `公单 -> 工单
Graph Rag -> GraphRAG
作息人员 -> 坐席人员`;

export function TranscriptionCorrections({
	initial,
	canEdit,
}: {
	initial: string;
	canEdit: boolean;
}) {
	const [saved, setSaved] = useState(initial);
	const [text, setText] = useState(initial);
	const [saving, setSaving] = useState(false);
	const [serverProblems, setServerProblems] = useState<CorrectionProblem[]>([]);
	const parsed = useMemo(() => parseCorrections(text), [text]);
	const problems =
		parsed.problems.length > 0 ? parsed.problems : serverProblems;

	const save = async () => {
		setSaving(true);
		setServerProblems([]);
		try {
			const response = await fetch(ENDPOINT, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ corrections: text }),
			});
			const body = (await response.json()) as {
				error?: string;
				problems?: CorrectionProblem[];
			};
			if (!response.ok) {
				setServerProblems(body.problems ?? []);
				throw new Error(body.error ?? "Could not save");
			}
			setSaved(text);
			toast.success("Saved. New transcripts use these corrections.");
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "Could not save");
		} finally {
			setSaving(false);
		}
	};

	return (
		<SettingsSection title="Corrections">
			<SettingsCard>
				<SettingsRow
					title="Fix words transcription keeps getting wrong"
					description={
						<>
							One per line: the wrong text, then <code>-&gt;</code>, then what
							it should say. Applied to every new transcript in this
							organization, including across word breaks; English matches whole
							words and ignores case. Use the vocabulary above for terms that
							are not recognized at all.
						</>
					}
				>
					<div className="flex flex-col gap-3 mt-4">
						<textarea
							aria-label="Corrections"
							className="flex px-3 py-2.5 w-full font-mono text-[16px] md:text-[13px] text-gray-12 bg-gray-1 rounded-lg border border-gray-4 transition-colors duration-200 outline-none resize-y min-h-[160px] placeholder:text-gray-9 hover:border-gray-5 focus:border-gray-7 focus:ring-2 focus:ring-gray-4 disabled:opacity-70"
							placeholder={PLACEHOLDER}
							value={text}
							readOnly={!canEdit}
							spellCheck={false}
							onChange={(event) => {
								setText(event.target.value);
								setServerProblems([]);
							}}
						/>
						{problems.length > 0 && (
							<SettingsNotice tone="danger" role="alert">
								<ul className="flex flex-col gap-1">
									{problems.slice(0, 8).map((problem) => (
										<li key={`${problem.line}-${problem.error}`}>
											{problem.line > 0 ? (
												<>
													Line {problem.line} <code>{problem.text}</code>:{" "}
												</>
											) : null}
											{problem.error}
										</li>
									))}
									{problems.length > 8 && (
										<li>…and {problems.length - 8} more</li>
									)}
								</ul>
							</SettingsNotice>
						)}
						<div className="flex flex-wrap gap-3 justify-between items-center">
							<p className="text-[13px] text-gray-10">
								{parsed.rules.length} / {MAX_CORRECTIONS} corrections
							</p>
							{canEdit && (
								<Button
									className="px-4 h-9 min-w-fit"
									spinner={saving}
									size="sm"
									variant="dark"
									disabled={
										saving || text === saved || parsed.problems.length > 0
									}
									onClick={save}
								>
									{saving ? null : "Save"}
								</Button>
							)}
						</div>
					</div>
				</SettingsRow>
			</SettingsCard>
		</SettingsSection>
	);
}
