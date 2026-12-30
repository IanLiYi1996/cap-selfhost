import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Where = (row: Row) => boolean;

const table = vi.hoisted(() => ({
	rows: [] as Record<string, unknown>[],
	inTransaction: false,
	writes: [] as boolean[],
}));

vi.mock("drizzle-orm", async (importOriginal) => ({
	...(await importOriginal<typeof import("drizzle-orm")>()),
	eq:
		(column: { name: string }, value: unknown): Where =>
		(row) =>
			row[column.name] === value,
	and:
		(...conditions: Where[]): Where =>
		(row) =>
			conditions.every((condition) => condition(row)),
}));

vi.mock("@cap/database", () => {
	const connection = {
		select: () => ({
			from: () => ({
				where: async (where: Where) =>
					structuredClone(table.rows.filter(where)),
			}),
		}),
		update: () => ({
			set: (values: Row) => ({
				where: async (where: Where) => {
					table.writes.push(table.inTransaction);
					for (const row of table.rows.filter(where)) {
						Object.assign(row, values);
					}
				},
			}),
		}),
		insert: () => ({
			values: (values: Row) => ({
				onDuplicateKeyUpdate: async ({ set }: { set: Row }) => {
					table.writes.push(table.inTransaction);
					const existing = table.rows.find(
						(row) =>
							row.organizationId === values.organizationId &&
							row.kind === values.kind,
					);
					if (existing) Object.assign(existing, set);
					else table.rows.push({ active: false, lastTest: null, ...values });
				},
			}),
		}),
		transaction: async (run: (tx: unknown) => Promise<unknown>) => {
			table.inTransaction = true;
			try {
				return await run(connection);
			} finally {
				table.inTransaction = false;
			}
		},
	};
	return { db: () => connection };
});

vi.mock("@cap/database/crypto", () => ({
	encrypt: async (text: string) =>
		`enc:${Buffer.from(text).toString("base64")}`,
	decrypt: async (text: string) =>
		Buffer.from(text.slice(4), "base64").toString(),
}));

vi.mock("@cap/env", () => ({
	serverEnv: () => ({ NEXTAUTH_SECRET: "secret" }),
	buildEnv: {},
}));

import type { TranscriptionServiceConfig } from "@/lib/transcription/service-config";
import {
	activeService,
	readServiceKey,
	recordTest,
	resolveKey,
	ServiceChangedError,
	type ServiceTestResult,
	saveService,
	serviceViews,
	useDeploymentDefault,
} from "@/lib/transcription/service-store";

const org = "org-1";
const user = "user-1";
const key = "sk-1234567890ab";
const custom: TranscriptionServiceConfig = {
	kind: "openai",
	baseUrl: "https://asr.example.com/v1",
	model: "large-v3",
	maxUploadMb: 25,
	maxChunkMinutes: null,
	sendVocabulary: true,
};
const gateway: TranscriptionServiceConfig = {
	...custom,
	kind: "voice-gateway",
	baseUrl: "https://vg.example.com",
	model: "lambda",
};
const passed: ServiceTestResult = {
	testedAt: "2026-12-26T00:00:00.000Z",
	passed: true,
	wordTimes: true,
	speakers: false,
	punctuation: true,
	seconds: 4.2,
	text: "好的。",
	error: null,
};
const replace = { action: "replace", key } as const;
const keep = { action: "keep" } as const;
const untested = {
	ok: false,
	error: "Test this configuration before turning it on",
};

const turnOn = async (config: TranscriptionServiceConfig) => {
	await recordTest(org, user, config, key, passed);
	expect(await saveService(org, user, config, replace, true)).toEqual({
		ok: true,
	});
};
const row = (kind: string) => table.rows.find((entry) => entry.kind === kind);

beforeEach(() => {
	table.rows = [];
	table.writes = [];
});

describe("resolveKey", () => {
	it("asks for the key again when the address moves to another origin", async () => {
		await turnOn(custom);
		for (const baseUrl of [
			"https://evil.example.com/v1",
			"http://asr.example.com/v1",
			"https://asr.example.com:8443/v1",
		]) {
			expect(await resolveKey(org, { ...custom, baseUrl }, keep)).toEqual({
				ok: false,
				error: "Enter the API key again for the new address",
			});
		}
		expect(
			await resolveKey(
				org,
				{ ...custom, baseUrl: "https://asr.example.com/v2" },
				keep,
			),
		).toEqual({ ok: true, key });
	});

	it("does not lend one service's key to the other", async () => {
		await turnOn(custom);
		expect(await resolveKey(org, gateway, keep)).toEqual({
			ok: true,
			key: null,
		});
	});

	it("replaces, removes and checks keys", async () => {
		await turnOn(custom);
		expect(
			await resolveKey(org, custom, { action: "replace", key: " new-key " }),
		).toEqual({ ok: true, key: "new-key" });
		expect(await resolveKey(org, custom, { action: "remove" })).toEqual({
			ok: true,
			key: null,
		});
		for (const bad of ["", "a b", "a\nb", "密钥"]) {
			expect(
				(await resolveKey(org, custom, { action: "replace", key: bad })).ok,
			).toBe(false);
		}
	});
});

describe("saveService", () => {
	it("only turns on what was tested, exactly", async () => {
		expect(await saveService(org, user, custom, replace, true)).toEqual(
			untested,
		);
		await recordTest(org, user, custom, key, { ...passed, passed: false });
		expect(await saveService(org, user, custom, keep, true)).toEqual(untested);
		await recordTest(org, user, custom, key, passed);
		expect(
			await saveService(org, user, { ...custom, model: "other" }, keep, true),
		).toEqual(untested);
		expect(
			await saveService(
				org,
				user,
				custom,
				{ action: "replace", key: "sk-other-key-000" },
				true,
			),
		).toEqual(untested);
		expect(await activeService(org)).toBeNull();
		expect(await saveService(org, user, custom, keep, true)).toEqual({
			ok: true,
		});
		expect(await activeService(org)).toEqual(custom);
	});

	it("keeps one service on at a time, switching in one transaction", async () => {
		await turnOn(custom);
		table.writes = [];
		await recordTest(org, user, gateway, key, passed);
		table.writes = [];
		await saveService(org, user, gateway, replace, true);
		expect(table.writes).toEqual([true, true]);
		expect(await activeService(org)).toEqual(gateway);
		expect(row("openai")?.active).toBe(false);
		expect(row("openai")?.baseUrl).toBe(custom.baseUrl);
	});

	it("saves without a test when it stays off", async () => {
		expect(await saveService(org, user, custom, replace, false)).toEqual({
			ok: true,
		});
		expect(await activeService(org)).toBeNull();
	});
});

describe("useDeploymentDefault", () => {
	it("turns everything off and keeps the settings", async () => {
		await turnOn(custom);
		await useDeploymentDefault(org, user);
		expect(await activeService(org)).toBeNull();
		expect(row("openai")).toMatchObject({ model: "large-v3", active: false });
	});
});

describe("recordTest", () => {
	it("adds an unused service that is turned off", async () => {
		await recordTest(org, user, custom, key, passed);
		expect(row("openai")?.active).toBe(false);
	});

	it("leaves the settings in use alone", async () => {
		await turnOn(custom);
		await recordTest(
			org,
			user,
			{ ...custom, baseUrl: "https://new.example.com", model: "new" },
			"another-key-1234",
			passed,
		);
		expect(await activeService(org)).toEqual(custom);
		expect(await readServiceKey(org, custom)).toBe(key);
	});
});

describe("readServiceKey", () => {
	it("refuses once the service is changed or turned off", async () => {
		await turnOn(custom);
		expect(await readServiceKey(org, custom)).toBe(key);
		for (const change of [
			{ baseUrl: "https://old.example.com/v1" },
			{ model: "old" },
		]) {
			await expect(
				readServiceKey(org, { ...custom, ...change }),
			).rejects.toBeInstanceOf(ServiceChangedError);
		}
		await expect(readServiceKey(org, gateway)).rejects.toBeInstanceOf(
			ServiceChangedError,
		);
		await useDeploymentDefault(org, user);
		await expect(readServiceKey(org, custom)).rejects.toBeInstanceOf(
			ServiceChangedError,
		);
	});
});

describe("serviceViews", () => {
	it("shows only the end of the key", async () => {
		await turnOn(custom);
		const views = await serviceViews(org);
		expect(views).toEqual([
			{
				...custom,
				active: true,
				hasKey: true,
				keyHint: "90ab",
				lastTest: passed,
			},
		]);
		const text = JSON.stringify(views);
		for (const secret of [key, "enc:", "encryptedApiKey", "fingerprint"]) {
			expect(text).not.toContain(secret);
		}
	});

	it("does not show a test of other settings", async () => {
		await turnOn(custom);
		await recordTest(org, user, { ...custom, model: "new" }, key, passed);
		expect((await serviceViews(org))[0]?.lastTest).toBeNull();
	});

	it("only reads the organization's own services", async () => {
		await turnOn(custom);
		expect(await serviceViews("org-2")).toEqual([]);
		expect(await activeService("org-2")).toBeNull();
		expect(await activeService(null)).toBeNull();
	});
});
