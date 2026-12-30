import { createHmac } from "node:crypto";
import { db } from "@cap/database";
import { decrypt, encrypt } from "@cap/database/crypto";
import {
	organizationTranscriptionServices as services,
	type TranscriptionServiceTest,
} from "@cap/database/schema";
import { serverEnv } from "@cap/env";
import type { Organisation, User } from "@cap/web-domain";
import { and, eq } from "drizzle-orm";
import {
	type KeyChange,
	keyHint,
	sameOrigin,
	type TranscriptionServiceConfig,
} from "@/lib/transcription/service-config";

export type ServiceTestResult = Omit<TranscriptionServiceTest, "fingerprint">;

export type ServiceView = TranscriptionServiceConfig & {
	active: boolean;
	hasKey: boolean;
	keyHint: string | null;
	/** Null when the last test was of other settings than these. */
	lastTest: ServiceTestResult | null;
};

export class ServiceChangedError extends Error {
	constructor() {
		super("The transcription service was changed during this transcription");
		this.name = "ServiceChangedError";
	}
}

type ServiceRow = typeof services.$inferSelect;

const MAX_KEY_LENGTH = 4096;

const organization = (orgId: string) =>
	eq(services.organizationId, orgId as Organisation.OrganisationId);

const readRows = (orgId: string): Promise<ServiceRow[]> =>
	db().select().from(services).where(organization(orgId));

const readRow = async (
	orgId: string,
	kind: TranscriptionServiceConfig["kind"],
): Promise<ServiceRow | undefined> => {
	const [row] = await db()
		.select()
		.from(services)
		.where(and(organization(orgId), eq(services.kind, kind)));
	return row;
};

const rowConfig = (row: ServiceRow): TranscriptionServiceConfig => ({
	kind: row.kind,
	baseUrl: row.baseUrl,
	model: row.model,
	maxUploadMb: row.maxUploadMb,
	maxChunkMinutes: row.maxChunkMinutes,
	sendVocabulary: row.sendVocabulary,
});

const rowKey = async (row: ServiceRow | undefined) =>
	row?.encryptedApiKey ? decrypt(row.encryptedApiKey) : null;

// Keyed, because the key is part of what was tested and this is stored.
const testFingerprint = (
	config: TranscriptionServiceConfig,
	key: string | null,
) =>
	createHmac("sha256", serverEnv().NEXTAUTH_SECRET)
		.update(
			JSON.stringify([
				"transcription-service-test",
				config.kind,
				config.baseUrl,
				config.model,
				config.maxUploadMb,
				config.maxChunkMinutes,
				config.sendVocabulary,
				key,
			]),
		)
		.digest("hex");

export async function serviceViews(orgId: string): Promise<ServiceView[]> {
	return Promise.all(
		(await readRows(orgId)).map(async (row) => {
			const config = rowConfig(row);
			const key = await rowKey(row);
			let lastTest: ServiceTestResult | null = null;
			if (row.lastTest?.fingerprint === testFingerprint(config, key)) {
				const { fingerprint: _, ...result } = row.lastTest;
				lastTest = result;
			}
			return {
				...config,
				active: row.active,
				hasKey: key !== null,
				keyHint: key === null ? null : keyHint(key),
				lastTest,
			};
		}),
	);
}

export async function activeService(
	orgId: string | null,
): Promise<TranscriptionServiceConfig | null> {
	if (!orgId) return null;
	const row = (await readRows(orgId)).find((entry) => entry.active);
	return row ? rowConfig(row) : null;
}

/** The key is only given out for the address and model it was saved with. */
export async function readServiceKey(
	orgId: string,
	config: TranscriptionServiceConfig,
): Promise<string | null> {
	const row = await readRow(orgId, config.kind);
	if (
		!row?.active ||
		row.baseUrl !== config.baseUrl ||
		row.model !== config.model
	) {
		throw new ServiceChangedError();
	}
	return rowKey(row);
}

export async function resolveKey(
	orgId: string,
	config: TranscriptionServiceConfig,
	change: KeyChange,
): Promise<{ ok: true; key: string | null } | { ok: false; error: string }> {
	if (change.action === "remove") return { ok: true, key: null };
	if (change.action === "replace") {
		const key = change.key.trim();
		if (!/^[\x21-\x7e]+$/.test(key) || key.length > MAX_KEY_LENGTH) {
			return { ok: false, error: "Enter a valid API key" };
		}
		return { ok: true, key };
	}
	const row = await readRow(orgId, config.kind);
	if (!row?.encryptedApiKey) return { ok: true, key: null };
	// Otherwise a saved key could be sent to, and read by, any server.
	if (!sameOrigin(row.baseUrl, config.baseUrl)) {
		return {
			ok: false,
			error: "Enter the API key again for the new address",
		};
	}
	return { ok: true, key: await rowKey(row) };
}

const rowValues = async (
	orgId: string,
	userId: string,
	config: TranscriptionServiceConfig,
	key: string | null,
) => ({
	...config,
	organizationId: orgId as Organisation.OrganisationId,
	encryptedApiKey: key === null ? null : await encrypt(key),
	updatedByUserId: userId as User.UserId,
});

export async function recordTest(
	orgId: string,
	userId: string,
	config: TranscriptionServiceConfig,
	key: string | null,
	result: ServiceTestResult,
): Promise<void> {
	const lastTest = { ...result, fingerprint: testFingerprint(config, key) };
	await db()
		.insert(services)
		.values({
			...(await rowValues(orgId, userId, config, key)),
			active: false,
			lastTest,
		})
		.onDuplicateKeyUpdate({ set: { lastTest } });
}

export async function saveService(
	orgId: string,
	userId: string,
	config: TranscriptionServiceConfig,
	change: KeyChange,
	active: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
	const resolved = await resolveKey(orgId, config, change);
	if (!resolved.ok) return resolved;
	if (active) {
		const test = (await readRow(orgId, config.kind))?.lastTest;
		if (
			!test?.passed ||
			test.fingerprint !== testFingerprint(config, resolved.key)
		) {
			return {
				ok: false,
				error: "Test this configuration before turning it on",
			};
		}
	}
	const values = {
		...(await rowValues(orgId, userId, config, resolved.key)),
		active,
	};
	await db().transaction(async (tx) => {
		if (active) {
			await tx
				.update(services)
				.set({ active: false })
				.where(organization(orgId));
		}
		await tx
			.insert(services)
			.values(values)
			.onDuplicateKeyUpdate({ set: values });
	});
	return { ok: true };
}

export async function useDeploymentDefault(
	orgId: string,
	userId: string,
): Promise<void> {
	await db()
		.update(services)
		.set({ active: false, updatedByUserId: userId as User.UserId })
		.where(organization(orgId));
}
