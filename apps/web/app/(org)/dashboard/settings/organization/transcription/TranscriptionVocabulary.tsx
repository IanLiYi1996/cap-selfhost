"use client";

import { Button } from "@cap/ui";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { toast } from "sonner";
import {
	MAX_VOCABULARY_TERMS,
	parseVocabulary,
	type VocabularyProblem,
} from "@/lib/transcribe-vocabulary";
import {
	SettingsCard,
	SettingsNotice,
	SettingsRow,
	SettingsSection,
	StatusChip,
} from "../_components/settings-ui";
import { TranscriptionCorrections } from "./TranscriptionCorrections";

type LanguageState = {
	language: string;
	terms: number;
	state: "READY" | "PENDING" | "FAILED" | "NONE";
	failureReason: string | null;
};

type Loaded =
	| { enabled: false }
	| {
			enabled: true;
			canEdit: boolean;
			text: string;
			updatedAt: string | null;
			corrections: string;
			languages: LanguageState[];
	  };

const ENDPOINT = "/api/organization/transcription-vocabulary";

const LANGUAGE_NAMES: Record<string, string> = {
	"zh-CN": "Chinese",
	"en-US": "English",
};

const PLACEHOLDER = `GraphRAG
Agent
派单
知识库
RAG 系统 -> RAG系统
C-plus-plus -> C++
五-G -> 5G`;

function StateChip({ state }: { state: LanguageState }) {
	if (state.state === "READY") {
		return <StatusChip tone="positive">Active</StatusChip>;
	}
	if (state.state === "PENDING") {
		return <StatusChip tone="warning">Applying…</StatusChip>;
	}
	if (state.state === "FAILED") {
		return <StatusChip tone="danger">Failed</StatusChip>;
	}
	return <StatusChip>Not set</StatusChip>;
}

export function TranscriptionVocabulary({
	customService,
}: {
	customService: boolean;
}) {
	const textareaId = useId();
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [text, setText] = useState("");
	const [saving, setSaving] = useState(false);
	const [serverProblems, setServerProblems] = useState<VocabularyProblem[]>([]);

	const load = useCallback(async (resetText: boolean) => {
		try {
			const response = await fetch(ENDPOINT, { cache: "no-store" });
			const body = (await response.json()) as Loaded & { error?: string };
			if (!response.ok) throw new Error(body.error ?? "Could not load");
			setLoaded(body);
			if (resetText && body.enabled) setText(body.text);
			setLoadError(null);
		} catch (error) {
			setLoadError(error instanceof Error ? error.message : "Could not load");
		}
	}, []);

	useEffect(() => {
		void load(true);
	}, [load]);

	const pending =
		loaded?.enabled === true &&
		loaded.languages.some((language) => language.state === "PENDING");

	useEffect(() => {
		if (!pending) return;
		const timer = setInterval(() => void load(false), 10_000);
		return () => clearInterval(timer);
	}, [pending, load]);

	const parsed = useMemo(() => parseVocabulary(text), [text]);
	const problems =
		parsed.problems.length > 0 ? parsed.problems : serverProblems;

	if (loadError) {
		return (
			<SettingsNotice tone="danger" role="alert">
				{loadError}
			</SettingsNotice>
		);
	}
	if (!loaded) {
		return <p className="text-sm text-gray-10">Loading…</p>;
	}
	if (!loaded.enabled) {
		return (
			<SettingsNotice>
				A custom vocabulary needs Amazon Transcribe as the transcription
				backend, which this instance does not use.
			</SettingsNotice>
		);
	}

	const dirty = text !== loaded.text;
	const partialLanguages =
		loaded.languages.some((language) => language.terms > 0) &&
		loaded.languages.some((language) => language.terms === 0);

	const save = async () => {
		setSaving(true);
		setServerProblems([]);
		try {
			const response = await fetch(ENDPOINT, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ text }),
			});
			const body = (await response.json()) as {
				error?: string;
				problems?: VocabularyProblem[];
				languages?: LanguageState[];
			};
			if (!response.ok) {
				setServerProblems(body.problems ?? []);
				throw new Error(body.error ?? "Could not save");
			}
			setLoaded({
				...loaded,
				text,
				updatedAt: new Date().toISOString(),
				languages: body.languages ?? loaded.languages,
			});
			toast.success("Saved. Transcribe takes a few minutes to apply it.");
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "Could not save");
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="flex flex-col gap-10">
			<SettingsSection title="Custom vocabulary">
				{customService && (
					<div className="mb-3">
						<SettingsNotice>
							Terms are sent to the custom service as a prompt. The status below
							is for Amazon Transcribe only.
						</SettingsNotice>
					</div>
				)}
				<SettingsCard>
					<SettingsRow
						title="Terms Transcribe should recognize"
						description={
							<>
								One term per line: product names, jargon, people, English words
								used in Chinese speech. To change how a term is written, put how
								it is said, then <code>-&gt;</code>, then how to show it.
								Numbers and symbols only go after <code>-&gt;</code>. Applies to
								new recordings and live captions in this organization; existing
								transcripts are not redone.
							</>
						}
					>
						<div className="flex flex-col gap-3 mt-4">
							<textarea
								id={textareaId}
								aria-label="Custom vocabulary"
								className="flex px-3 py-2.5 w-full font-mono text-[16px] md:text-[13px] text-gray-12 bg-gray-1 rounded-lg border border-gray-4 transition-colors duration-200 outline-none resize-y min-h-[240px] placeholder:text-gray-9 hover:border-gray-5 focus:border-gray-7 focus:ring-2 focus:ring-gray-4 disabled:opacity-70"
								placeholder={PLACEHOLDER}
								value={text}
								readOnly={!loaded.canEdit}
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
									{parsed.terms.length} / {MAX_VOCABULARY_TERMS} terms
									{loaded.canEdit
										? ""
										: " · only owners and admins can change this"}
								</p>
								{loaded.canEdit && (
									<Button
										className="px-4 h-9 min-w-fit"
										spinner={saving}
										size="sm"
										variant="dark"
										disabled={
											saving || !dirty || parsed.problems.length > 0 || pending
										}
										onClick={save}
									>
										{saving ? null : "Save"}
									</Button>
								)}
							</div>
						</div>
					</SettingsRow>
					{loaded.languages.map((language) => (
						<SettingsRow
							key={language.language}
							title={`${LANGUAGE_NAMES[language.language] ?? language.language} (${language.language})`}
							meta={<StateChip state={language} />}
							description={
								language.state === "FAILED"
									? `Transcribe rejected the list: ${language.failureReason ?? "unknown reason"}`
									: language.state === "PENDING"
										? "Transcribe is building this vocabulary; it usually takes a few minutes."
										: `${language.terms} terms`
							}
						/>
					))}
				</SettingsCard>
				{partialLanguages && (
					<div className="mt-3">
						<SettingsNotice>
							Live captions use the vocabulary only when every language above
							has terms, because Transcribe stops a live stream whose detected
							language has none. Add at least one Latin-letter term (it goes to
							every language) to cover live captions too.
						</SettingsNotice>
					</div>
				)}
			</SettingsSection>
			<TranscriptionCorrections
				initial={loaded.corrections}
				canEdit={loaded.canEdit}
			/>
		</div>
	);
}
