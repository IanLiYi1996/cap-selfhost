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
const entry = (tag: string) => {
	const found = journal.entries.find((candidate) => candidate.tag === tag);
	if (!found) throw new Error(`${tag} is not in the journal`);
	return found;
};

// drizzle's MySQL migrator runs a migration only when its `when` is newer
// than the newest one already applied.
const wouldRun = (lastApplied: number) =>
	new Set(
		journal.entries
			.filter((candidate) => candidate.when > lastApplied)
			.map((candidate) => candidate.tag),
	);

// What installs of earlier versions of this fork had applied last.
const FORK_MCP_SCOPES_AT = 1796030648193; // the fork's 0066_mcp_token_scopes
const REPAIR = entry("0077_repair_meeting_tables");

describe("migration journal", () => {
	it("numbers migrations in order with unique tags", () => {
		expect(journal.entries.map((candidate) => candidate.idx)).toEqual(
			journal.entries.map((_, index) => index),
		);
		expect(
			new Set(journal.entries.map((candidate) => candidate.tag)).size,
		).toBe(journal.entries.length);
	});

	it("still creates upstream's 0066 and 0067 tables on installs that ran the fork's MCP scope migration first", () => {
		const run = wouldRun(FORK_MCP_SCOPES_AT);
		const created = new Set([...run].flatMap((tag) => createdTables(sql(tag))));
		for (const tag of [
			"0066_meeting_notes_trial_uses",
			"0067_meeting_audio_usage",
		]) {
			expect(run.has(tag)).toBe(false);
			expect(sql(tag)).not.toMatch(/ALTER TABLE|CREATE INDEX/);
			for (const table of createdTables(sql(tag)))
				expect(created, `${tag} creates ${table}`).toContain(table);
		}
	});

	it("runs upstream's MCP scope migration on those installs without tripping on the fork's scope column", () => {
		for (const lastApplied of [FORK_MCP_SCOPES_AT, REPAIR.when]) {
			const run = wouldRun(lastApplied);
			expect(run.has("0076_mcp_oauth_scope")).toBe(true);
		}
		// The repair has run there already and must not run twice.
		expect(wouldRun(REPAIR.when).has("0077_repair_meeting_tables")).toBe(false);
		const scope = sql("0076_mcp_oauth_scope");
		expect(scope).toMatch(/information_schema\.columns/);
		for (const table of ["mcp_oauth_codes", "mcp_oauth_tokens"]) {
			expect(scope).toContain(
				`ALTER TABLE \`${table}\` ADD \`scope\` varchar(255) DEFAULT ''caps:read'' NOT NULL`,
			);
			expect(scope).toContain(
				`ALTER TABLE \`${table}\` MODIFY \`scope\` varchar(255) DEFAULT ''caps:read'' NOT NULL`,
			);
		}
		expect(journal.entries.map((candidate) => candidate.tag)).not.toContain(
			"0076_mcp_token_scopes",
		);
	});
});
