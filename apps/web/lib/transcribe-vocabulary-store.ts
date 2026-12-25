import "server-only";

import {
	GetObjectCommand,
	NoSuchKey,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import {
	BadRequestException,
	ConflictException,
	CreateVocabularyCommand,
	DeleteVocabularyCommand,
	GetVocabularyCommand,
	type LanguageCode,
	NotFoundException,
	TranscribeClient,
	UpdateVocabularyCommand,
} from "@aws-sdk/client-transcribe";
import { serverEnv } from "@cap/env";
import {
	isAwsTranscribeConfigured,
	streamingLanguageOptions,
} from "@/lib/aws-transcribe";
import {
	parseVocabulary,
	termsForLanguage,
	type VocabularyProblem,
	vocabularyFile,
	vocabularyFileTooLarge,
	vocabularyName,
} from "@/lib/transcribe-vocabulary";
import {
	type CorrectionProblem,
	type CorrectionRule,
	parseCorrections,
} from "@/lib/transcript-corrections";

/**
 * The text an admin typed is kept next to the files Transcribe reads, in the
 * system bucket, so the editor shows it back exactly as written.
 */

export type VocabularySource = {
	version: 1;
	text: string;
	updatedAt: string;
	updatedBy: string;
};

export type VocabularyState = {
	language: string;
	terms: number;
	state: "READY" | "PENDING" | "FAILED" | "NONE";
	failureReason: string | null;
};

const prefix = (orgId: string) => `system/transcribe-vocabulary/${orgId}`;

const clients = () => {
	const env = serverEnv();
	return {
		bucket: env.CAP_AWS_BUCKET,
		s3: new S3Client({ region: env.CAP_AWS_REGION }),
		transcribe: new TranscribeClient({ region: env.CAP_AWS_REGION }),
	};
};

export const vocabularyLanguages = () =>
	streamingLanguageOptions(serverEnv().TRANSCRIBE_LANGUAGE_OPTIONS);

export async function loadVocabularySource(
	orgId: string,
): Promise<VocabularySource | null> {
	const { s3, bucket } = clients();
	try {
		const object = await s3.send(
			new GetObjectCommand({
				Bucket: bucket,
				Key: `${prefix(orgId)}/source.json`,
			}),
		);
		const value = JSON.parse(
			(await object.Body?.transformToString()) ?? "",
		) as VocabularySource;
		return value?.version === 1 ? value : null;
	} catch (error) {
		if (error instanceof NoSuchKey) return null;
		throw error;
	}
}

async function getVocabulary(client: TranscribeClient, name: string) {
	try {
		return await client.send(
			new GetVocabularyCommand({ VocabularyName: name }),
		);
	} catch (error) {
		if (
			error instanceof NotFoundException ||
			error instanceof BadRequestException
		) {
			return null;
		}
		throw error;
	}
}

export async function vocabularyStates(
	orgId: string,
	source: VocabularySource | null,
): Promise<VocabularyState[]> {
	const { transcribe } = clients();
	const { terms } = parseVocabulary(source?.text ?? "");
	return Promise.all(
		vocabularyLanguages().map(async (language) => {
			const count = termsForLanguage(terms, language).length;
			const vocabulary = await getVocabulary(
				transcribe,
				vocabularyName(orgId, language),
			);
			return {
				language,
				terms: count,
				state: (vocabulary?.VocabularyState ??
					"NONE") as VocabularyState["state"],
				failureReason: vocabulary?.FailureReason ?? null,
			};
		}),
	);
}

export type SaveResult =
	| { ok: true }
	| { ok: false; problems: VocabularyProblem[] }
	| { ok: false; busy: true };

export async function saveVocabulary(
	orgId: string,
	text: string,
	userId: string,
): Promise<SaveResult> {
	const { terms, problems } = parseVocabulary(text);
	if (problems.length > 0) return { ok: false, problems };

	const { s3, transcribe, bucket } = clients();
	const plan = vocabularyLanguages().map((language) => {
		const languageTerms = termsForLanguage(terms, language);
		return {
			language,
			name: vocabularyName(orgId, language),
			file: languageTerms.length > 0 ? vocabularyFile(languageTerms) : null,
		};
	});
	if (plan.some((entry) => entry.file && vocabularyFileTooLarge(entry.file))) {
		return {
			ok: false,
			problems: [
				{
					line: 0,
					text: "",
					error: "The list is over Transcribe's 50 KB limit; remove some terms",
				},
			],
		};
	}

	const existing = await Promise.all(
		plan.map((entry) => getVocabulary(transcribe, entry.name)),
	);
	// Transcribe rejects changes to a vocabulary it is still building.
	if (
		existing.some((vocabulary) => vocabulary?.VocabularyState === "PENDING")
	) {
		return { ok: false, busy: true };
	}

	await s3.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: `${prefix(orgId)}/source.json`,
			Body: JSON.stringify({
				version: 1,
				text,
				updatedAt: new Date().toISOString(),
				updatedBy: userId,
			} satisfies VocabularySource),
			ContentType: "application/json",
		}),
	);

	for (const [index, entry] of plan.entries()) {
		const current = existing[index];
		if (!entry.file) {
			if (current) {
				await transcribe
					.send(new DeleteVocabularyCommand({ VocabularyName: entry.name }))
					.catch((error) => {
						if (!(error instanceof NotFoundException)) throw error;
					});
			}
			continue;
		}
		const key = `${prefix(orgId)}/${entry.language}.txt`;
		await s3.send(
			new PutObjectCommand({
				Bucket: bucket,
				Key: key,
				Body: entry.file,
				ContentType: "text/plain; charset=utf-8",
			}),
		);
		const input = {
			VocabularyName: entry.name,
			LanguageCode: entry.language as LanguageCode,
			VocabularyFileUri: `s3://${bucket}/${key}`,
		};
		try {
			await transcribe.send(
				current
					? new UpdateVocabularyCommand(input)
					: new CreateVocabularyCommand(input),
			);
		} catch (error) {
			if (error instanceof ConflictException) return { ok: false, busy: true };
			throw error;
		}
	}
	return { ok: true };
}

/**
 * The organization's vocabularies a transcription can use now, by language.
 * One that is still building or failed is left out rather than failing the
 * transcription.
 */
export async function readyVocabularies(
	orgId: string | null | undefined,
): Promise<Record<string, string>> {
	if (!orgId || !isAwsTranscribeConfigured()) return {};
	try {
		const { transcribe } = clients();
		const entries = await Promise.all(
			vocabularyLanguages().map(async (language) => {
				const name = vocabularyName(orgId, language);
				const vocabulary = await getVocabulary(transcribe, name);
				return vocabulary?.VocabularyState === "READY"
					? [[language, name] as const]
					: [];
			}),
		);
		return Object.fromEntries(entries.flat());
	} catch (error) {
		console.error("[transcribe-vocabulary] lookup failed", error);
		return {};
	}
}

const correctionsKey = (orgId: string) => `${prefix(orgId)}/corrections.json`;

export async function loadCorrectionsSource(
	orgId: string,
): Promise<VocabularySource | null> {
	const { s3, bucket } = clients();
	try {
		const object = await s3.send(
			new GetObjectCommand({ Bucket: bucket, Key: correctionsKey(orgId) }),
		);
		const value = JSON.parse(
			(await object.Body?.transformToString()) ?? "",
		) as VocabularySource;
		return value?.version === 1 ? value : null;
	} catch (error) {
		if (error instanceof NoSuchKey) return null;
		throw error;
	}
}

export async function saveCorrections(
	orgId: string,
	text: string,
	userId: string,
): Promise<{ ok: true } | { ok: false; problems: CorrectionProblem[] }> {
	const { problems } = parseCorrections(text);
	if (problems.length > 0) return { ok: false, problems };
	const { s3, bucket } = clients();
	await s3.send(
		new PutObjectCommand({
			Bucket: bucket,
			Key: correctionsKey(orgId),
			Body: JSON.stringify({
				version: 1,
				text,
				updatedAt: new Date().toISOString(),
				updatedBy: userId,
			} satisfies VocabularySource),
			ContentType: "application/json",
		}),
	);
	return { ok: true };
}

/** The organization's corrections; none when they cannot be read, rather
 * than failing the transcription. */
export async function correctionRules(
	orgId: string | null | undefined,
): Promise<CorrectionRule[]> {
	if (!orgId) return [];
	try {
		const source = await loadCorrectionsSource(orgId);
		return source ? parseCorrections(source.text).rules : [];
	} catch (error) {
		console.error("[transcript-corrections] lookup failed", error);
		return [];
	}
}

/**
 * How the organization writes its names and terms: each vocabulary term as
 * it is shown, and the right side of each correction. Empty when nothing is
 * set or it cannot be read.
 */
export async function organizationGlossary(
	orgId: string | null | undefined,
): Promise<string[]> {
	if (!orgId) return [];
	try {
		const [vocabulary, corrections] = await Promise.all([
			loadVocabularySource(orgId),
			correctionRules(orgId),
		]);
		const terms = [
			...parseVocabulary(vocabulary?.text ?? "").terms.map(
				(term) => term.displayAs ?? term.phrase.replace(/-/g, " "),
			),
			...corrections.map((rule) => rule.right),
		];
		return [...new Set(terms.map((term) => term.trim()).filter(Boolean))];
	} catch (error) {
		console.error("[transcribe-vocabulary] glossary lookup failed", error);
		return [];
	}
}
