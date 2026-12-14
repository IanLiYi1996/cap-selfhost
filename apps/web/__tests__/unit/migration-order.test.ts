import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const dir = join(__dirname, "../../../../packages/database/migrations");
const journal = JSON.parse(
	readFileSync(join(dir, "meta/_journal.json"), "utf8"),
) as { entries: { idx: number; tag: string; when: number }[] };
const sql = (tag: string) => readFileSync(join(dir, `${tag}.sql`), "utf8");
const createdTables = (text: string) =>
	[...text.matchAll(/CREATE TABLE (?:IF NOT EXISTS )?`([^`]+)`/g)].map(
		(match) => match[1],
	);

// drizzle's MySQL migrator runs a migration only when its `when` is newer
// than the newest one already applied.
const wouldRun = (lastApplied: number) =>
	journal.entries.filter((entry) => entry.when > lastApplied);

describe("migration journal", () => {
	it("numbers migrations in order with unique tags", () => {
		expect(journal.entries.map((entry) => entry.idx)).toEqual(
			journal.entries.map((_, index) => index),
		);
		expect(new Set(journal.entries.map((entry) => entry.tag)).size).toBe(
			journal.entries.length,
		);
	});

	it("still creates every table on installs that ran this fork's MCP scope migration before upstream's 0066 and 0067", () => {
		const scopes = journal.entries.find(
			(entry) => entry.tag === "0076_mcp_token_scopes",
		);
		expect(scopes).toBeDefined();
		const lastApplied = scopes?.when ?? 0;
		const run = new Set(wouldRun(lastApplied).map((entry) => entry.tag));
		const skipped = journal.entries.filter(
			(entry) =>
				entry.idx < (scopes?.idx ?? 0) &&
				entry.idx >= 66 &&
				!run.has(entry.tag),
		);
		// The scope migration itself must not run twice there.
		expect(run.has("0076_mcp_token_scopes")).toBe(false);
		const repaired = new Set(
			[...run].flatMap((tag) => createdTables(sql(tag))),
		);
		for (const entry of skipped) {
			for (const table of createdTables(sql(entry.tag))) {
				expect(repaired, `${entry.tag} creates ${table}`).toContain(table);
			}
			expect(sql(entry.tag)).not.toMatch(/ALTER TABLE|CREATE INDEX/);
		}
	});
});
