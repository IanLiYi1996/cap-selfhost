import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// "use workflow" bodies run in a sandbox without Node globals such as Buffer,
// and serverEnv()'s validators use them, so env must only be read in steps.
// The unit tests mock serverEnv, so only a source check catches this.
const WORKFLOWS_DIR = join(__dirname, "../../workflows");
const ENV_ACCESS =
	/\b(serverEnv|isMediaTaskConfigured|isTranscriptionConfigured)\(|process\.env\b/;

function workflowBodies(source: string) {
	const heads = [
		...source.matchAll(/\n(?:export )?(?:async )?function (\w+)\(/g),
	];
	return heads.flatMap((head, i) => {
		const start = head.index ?? 0;
		const end = heads[i + 1]?.index ?? source.length;
		const body = source.slice(start, end);
		const directive = body.match(/"use (workflow|step)"/);
		return directive?.[1] === "workflow" ? [{ name: head[1], body }] : [];
	});
}

// Step arguments and results are kept in the workflow's records.
const KEY_IN_STEP_SIGNATURE = /apiKey|ServiceKey/i;

function stepSignatures(source: string) {
	const heads = [...source.matchAll(/\n(?:export )?async function (\w+)\(/g)];
	return heads.flatMap((head, i) => {
		const start = head.index ?? 0;
		const body = source.slice(start, heads[i + 1]?.index ?? source.length);
		const end = body.indexOf('"use step"');
		return end === -1 ? [] : [{ name: head[1], signature: body.slice(0, end) }];
	});
}

describe("workflow bodies", () => {
	const files = readdirSync(WORKFLOWS_DIR).filter((f) => f.endsWith(".ts"));

	it("finds the workflows it is meant to guard", () => {
		const names = files.flatMap((f) =>
			workflowBodies(readFileSync(join(WORKFLOWS_DIR, f), "utf8")).map(
				(w) => w.name,
			),
		);
		expect(names).toContain("transcribeVideoWorkflow");
		expect(names).toContain("backfillEditTranscriptWorkflow");
	});

	it("never pass a service key into or out of a step", () => {
		const signatures = files.flatMap((file) =>
			stepSignatures(readFileSync(join(WORKFLOWS_DIR, file), "utf8")),
		);
		expect(signatures.map((step) => step.name)).toContain(
			"transcribeWithCustomService",
		);
		expect(
			signatures.filter((step) => KEY_IN_STEP_SIGNATURE.test(step.signature)),
		).toEqual([]);
	});

	it("never read server env outside a step", () => {
		const offenders = files.flatMap((file) =>
			workflowBodies(readFileSync(join(WORKFLOWS_DIR, file), "utf8")).flatMap(
				({ name, body }) =>
					body
						.split("\n")
						.filter((line) => ENV_ACCESS.test(line))
						.map((line) => `${file} ${name}: ${line.trim()}`),
			),
		);
		expect(offenders).toEqual([]);
	});
});
