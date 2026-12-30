"use client";

import { Button, Input } from "@cap/ui";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import {
	DEFAULT_MAX_UPLOAD_MB,
	type KeyChange,
	sameOrigin,
	type TranscriptionServiceConfig,
	type TranscriptionServiceKind,
} from "@/lib/transcription/service-config";
import type {
	ServiceTestResult,
	ServiceView,
} from "@/lib/transcription/service-store";
import {
	SettingsCard,
	SettingsNotice,
	SettingsRow,
	SettingsSection,
	StatusChip,
	settingsFieldClass,
} from "../_components/settings-ui";

type Loaded = {
	canEdit: boolean;
	deploymentDefault: string | null;
	services: ServiceView[];
};

type Choice = "default" | TranscriptionServiceKind;

type Draft = {
	baseUrl: string;
	model: string;
	maxUploadMb: string;
	maxChunkMinutes: string;
	sendVocabulary: boolean;
	keyAction: KeyChange["action"];
	key: string;
};

type Tested = { request: string; result: ServiceTestResult };

const ENDPOINT = "/api/organization/transcription-service";
const NAMES: Record<TranscriptionServiceKind, string> = {
	openai: "Custom service",
	"voice-gateway": "Voice Gateway",
};
const MODES = [
	["lambda", "Lambda"],
	["gpu", "GPU"],
] as const;

function draftFor(
	kind: TranscriptionServiceKind,
	saved: ServiceView | undefined,
): Draft {
	return {
		baseUrl: saved?.baseUrl ?? "",
		model: saved?.model ?? (kind === "voice-gateway" ? "lambda" : ""),
		maxUploadMb: String(saved?.maxUploadMb ?? DEFAULT_MAX_UPLOAD_MB),
		maxChunkMinutes: saved?.maxChunkMinutes
			? String(saved.maxChunkMinutes)
			: "",
		sendVocabulary: saved?.sendVocabulary ?? true,
		keyAction: "keep",
		key: "",
	};
}

const draftsFor = (services: ServiceView[]) => {
	const draft = (kind: TranscriptionServiceKind) =>
		draftFor(
			kind,
			services.find((service) => service.kind === kind),
		);
	return { openai: draft("openai"), "voice-gateway": draft("voice-gateway") };
};

const activeChoice = (services: ServiceView[]): Choice =>
	services.find((service) => service.active)?.kind ?? "default";

const draftConfig = (
	kind: TranscriptionServiceKind,
	draft: Draft,
): TranscriptionServiceConfig => ({
	kind,
	baseUrl: draft.baseUrl.trim(),
	model: draft.model.trim(),
	maxUploadMb: Number(draft.maxUploadMb),
	maxChunkMinutes: draft.maxChunkMinutes.trim()
		? Number(draft.maxChunkMinutes)
		: null,
	sendVocabulary: draft.sendVocabulary,
});

async function send<T>(
	url: string,
	method: "PUT" | "POST",
	body: unknown,
): Promise<T> {
	const response = await fetch(url, {
		method,
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
	const answer = (await response.json().catch(() => null)) as
		| (T & { error?: string | null })
		| null;
	if (!response.ok || !answer) {
		throw new Error(answer?.error ?? "The request failed. Try again.");
	}
	return answer;
}

function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="flex flex-col gap-1.5 sm:flex-row sm:gap-4 sm:items-center">
			<span className="w-28 text-[13px] text-gray-11 shrink-0">{label}</span>
			<div className="flex flex-1 gap-2 items-center min-w-0">{children}</div>
		</div>
	);
}

function Capability({ label, found }: { label: string; found: boolean }) {
	return (
		<StatusChip tone={found ? "positive" : "neutral"}>
			{label} {found ? "✓" : "✗"}
		</StatusChip>
	);
}

function TestResult({ result }: { result: ServiceTestResult }) {
	if (!result.passed) {
		return (
			<SettingsNotice tone="danger" role="alert">
				{result.error ?? "The test failed"}
			</SettingsNotice>
		);
	}
	return (
		<SettingsNotice>
			<div className="flex flex-wrap gap-2 items-center">
				<Capability label="Word times" found={result.wordTimes} />
				<Capability label="Speakers" found={result.speakers} />
				<Capability label="Punctuation" found={result.punctuation} />
				<span>{result.seconds} s</span>
			</div>
			<p className="mt-2 break-words">{result.text}</p>
			{!result.wordTimes && (
				<p className="mt-2">
					Word positions are estimated, so cuts made from the transcript may be
					slightly off.
				</p>
			)}
			{!result.speakers && (
				<p className="mt-2">Captions will not show who is speaking.</p>
			)}
		</SettingsNotice>
	);
}

export function TranscriptionService({
	onActive,
}: {
	/** Told whether recordings go to a service other than the default. */
	onActive?: (active: boolean) => void;
}) {
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [choice, setChoice] = useState<Choice>("default");
	const [drafts, setDrafts] = useState(() => draftsFor([]));
	const [tested, setTested] = useState<
		Partial<Record<TranscriptionServiceKind, Tested>>
	>({});
	const [busy, setBusy] = useState<"test" | "save" | null>(null);

	const show = useCallback(
		(state: Loaded) => {
			const active = activeChoice(state.services);
			setLoaded(state);
			setChoice(active);
			setDrafts(draftsFor(state.services));
			setTested({});
			onActive?.(active !== "default");
		},
		[onActive],
	);

	useEffect(() => {
		const load = async () => {
			try {
				const response = await fetch(ENDPOINT, { cache: "no-store" });
				const body = (await response.json()) as Loaded & { error?: string };
				if (!response.ok) throw new Error(body.error ?? "Could not load");
				show(body);
			} catch (error) {
				setLoadError(error instanceof Error ? error.message : "Could not load");
			}
		};
		void load();
	}, [show]);

	if (loadError) {
		return (
			<SettingsNotice tone="danger" role="alert">
				{loadError}
			</SettingsNotice>
		);
	}
	if (!loaded) return <p className="text-sm text-gray-10">Loading…</p>;

	const defaultName = loaded.deploymentDefault ?? "None";
	const active = activeChoice(loaded.services);

	if (!loaded.canEdit) {
		const service = loaded.services.find((entry) => entry.active);
		return (
			<SettingsSection title="Transcription service">
				<SettingsCard>
					<SettingsRow
						title={service ? NAMES[service.kind] : defaultName}
						description={
							service
								? `${service.baseUrl} · ${service.model}`
								: "Deployment default"
						}
					/>
				</SettingsCard>
			</SettingsSection>
		);
	}

	const kind = choice === "default" ? null : choice;
	const draft = kind ? drafts[kind] : null;
	const saved = loaded.services.find((service) => service.kind === kind);
	const newHost = Boolean(
		draft && saved?.hasKey && !sameOrigin(saved.baseUrl, draft.baseUrl),
	);
	const mustEnterKey = newHost && draft?.keyAction === "keep";
	const showsKeyInput =
		mustEnterKey || draft?.keyAction === "replace" || !saved?.hasKey;
	const key: KeyChange =
		draft && draft.keyAction !== "remove" && showsKeyInput && draft.key.trim()
			? { action: "replace", key: draft.key.trim() }
			: { action: draft?.keyAction === "remove" ? "remove" : "keep" };
	const missingKey =
		key.action === "keep" && (mustEnterKey || draft?.keyAction === "replace");

	const config = kind && draft ? draftConfig(kind, draft) : null;
	const request = JSON.stringify({ config, key });
	const isSaved =
		kind !== null &&
		saved !== undefined &&
		request ===
			JSON.stringify({
				config: draftConfig(kind, draftFor(kind, saved)),
				key: { action: "keep" },
			});
	const lastTested = kind ? tested[kind] : undefined;
	const result =
		lastTested?.request === request
			? lastTested.result
			: isSaved
				? saved?.lastTest
				: null;
	const canSave =
		kind === null
			? active !== "default"
			: Boolean(result?.passed) && !(isSaved && active === kind);

	const change = (values: Partial<Draft>) => {
		if (!kind) return;
		setDrafts((current) => ({
			...current,
			[kind]: { ...current[kind], ...values },
		}));
	};

	const test = async () => {
		if (!kind) return;
		setBusy("test");
		try {
			const answer = await send<ServiceTestResult>(`${ENDPOINT}/test`, "POST", {
				config,
				key,
			});
			setTested((current) => ({
				...current,
				[kind]: { request, result: answer },
			}));
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "The test failed");
		} finally {
			setBusy(null);
		}
	};

	const save = async () => {
		setBusy("save");
		try {
			show(
				await send<Loaded>(
					ENDPOINT,
					"PUT",
					kind
						? { use: "custom", config, key, active: true }
						: { use: "default" },
				),
			);
			toast.success("Saved. New recordings use this service.");
		} catch (error) {
			toast.error(error instanceof Error ? error.message : "Could not save");
		} finally {
			setBusy(null);
		}
	};

	const option = (value: Choice, name: string, note: string) => (
		<label
			key={value}
			className="flex gap-3 items-center px-4 py-3 text-sm cursor-pointer sm:px-5 text-gray-12"
		>
			<input
				type="radio"
				name="transcription-service"
				checked={choice === value}
				disabled={busy !== null}
				onChange={() => setChoice(value)}
			/>
			<span className="font-medium">{name}</span>
			<span className="text-[13px] text-gray-10">{note}</span>
		</label>
	);

	return (
		<SettingsSection title="Transcription service">
			<SettingsCard>
				{option("default", defaultName, "deployment default")}
				{option("openai", NAMES.openai, "OpenAI-compatible")}
				{option("voice-gateway", NAMES["voice-gateway"], "")}
				{kind && draft && (
					<fieldset
						disabled={busy !== null}
						className="flex flex-col gap-3 px-4 py-4 sm:px-5"
					>
						<Field label="Base URL">
							<Input
								aria-label="Base URL"
								className={settingsFieldClass}
								placeholder={
									kind === "openai"
										? "https://asr.example.com/v1"
										: "https://voice-gateway.example.com"
								}
								value={draft.baseUrl}
								spellCheck={false}
								onChange={(event) => change({ baseUrl: event.target.value })}
							/>
						</Field>
						{kind === "openai" ? (
							<Field label="Model">
								<Input
									aria-label="Model"
									className={settingsFieldClass}
									placeholder="large-v3"
									value={draft.model}
									spellCheck={false}
									onChange={(event) => change({ model: event.target.value })}
								/>
							</Field>
						) : (
							<Field label="Recognition">
								<select
									aria-label="Recognition"
									className={`${settingsFieldClass} px-3 text-[13px] border text-gray-12`}
									value={draft.model}
									onChange={(event) => change({ model: event.target.value })}
								>
									{MODES.map(([value, name]) => (
										<option key={value} value={value}>
											{name}
										</option>
									))}
								</select>
							</Field>
						)}
						<Field label="API key">
							{draft.keyAction === "remove" ? (
								<>
									<span className="text-[13px] text-gray-11">
										Removed when you save
									</span>
									<Button
										size="sm"
										variant="gray"
										onClick={() => change({ keyAction: "keep" })}
									>
										Undo
									</Button>
								</>
							) : showsKeyInput ? (
								<>
									<Input
										aria-label="API key"
										type="password"
										autoComplete="off"
										className={settingsFieldClass}
										placeholder={
											mustEnterKey
												? "Enter the key again for the new address"
												: ""
										}
										required={missingKey || mustEnterKey}
										value={draft.key}
										onChange={(event) => change({ key: event.target.value })}
									/>
									{saved?.hasKey && draft.keyAction === "replace" && (
										<Button
											size="sm"
											variant="gray"
											onClick={() => change({ keyAction: "keep", key: "" })}
										>
											Cancel
										</Button>
									)}
								</>
							) : (
								<>
									<span className="text-[13px] text-gray-11">
										{saved?.keyHint
											? `Saved · ends in ${saved.keyHint}`
											: "Saved"}
									</span>
									<Button
										size="sm"
										variant="gray"
										onClick={() => change({ keyAction: "replace", key: "" })}
									>
										Replace
									</Button>
									<Button
										size="sm"
										variant="gray"
										onClick={() => change({ keyAction: "remove", key: "" })}
									>
										Remove
									</Button>
								</>
							)}
						</Field>
						{kind === "openai" && (
							<>
								<Field label="Max upload">
									<Input
										aria-label="Max upload"
										type="number"
										min={2}
										className={`${settingsFieldClass} max-w-28`}
										value={draft.maxUploadMb}
										onChange={(event) =>
											change({ maxUploadMb: event.target.value })
										}
									/>
									<span className="text-[13px] text-gray-10">
										MB; longer recordings are sent in parts
									</span>
								</Field>
								<Field label="Max length">
									<Input
										aria-label="Max length"
										type="number"
										min={3}
										className={`${settingsFieldClass} max-w-28`}
										placeholder="No limit"
										value={draft.maxChunkMinutes}
										onChange={(event) =>
											change({ maxChunkMinutes: event.target.value })
										}
									/>
									<span className="text-[13px] text-gray-10">minutes</span>
								</Field>
							</>
						)}
						<label className="flex gap-2 items-center text-[13px] text-gray-11">
							<input
								type="checkbox"
								checked={draft.sendVocabulary}
								onChange={(event) =>
									change({ sendVocabulary: event.target.checked })
								}
							/>
							{kind === "openai"
								? "Send vocabulary as a prompt"
								: "Send vocabulary as hotwords"}
						</label>
						{kind === "voice-gateway" && (
							<SettingsNotice>
								Recordings are also stored in Voice Gateway, for 7 days by
								default. Deleting a video here does not delete that copy.
							</SettingsNotice>
						)}
						{result && <TestResult result={result} />}
					</fieldset>
				)}
				<div className="flex flex-wrap gap-3 justify-between items-center px-4 py-3 sm:px-5">
					<p className="flex-1 text-[13px] text-gray-10 basis-64">
						{kind &&
							`Finished recordings are transcribed only by this service; if it fails, the video shows an error. Live captions and desktop meeting clips still use ${loaded.deploymentDefault ?? "the deployment default"}.`}
					</p>
					<div className="flex gap-2">
						{kind && (
							<Button
								size="sm"
								variant="gray"
								spinner={busy === "test"}
								disabled={
									busy !== null ||
									missingKey ||
									!config?.baseUrl ||
									!config.model
								}
								onClick={test}
							>
								{busy === "test" ? "Testing…" : "Test"}
							</Button>
						)}
						<Button
							size="sm"
							variant="dark"
							spinner={busy === "save"}
							disabled={busy !== null || !canSave}
							onClick={save}
						>
							{busy === "save" ? "Saving…" : "Save"}
						</Button>
					</div>
				</div>
			</SettingsCard>
		</SettingsSection>
	);
}
