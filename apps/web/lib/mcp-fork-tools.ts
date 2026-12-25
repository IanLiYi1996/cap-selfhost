import "server-only";

import { McpAgentApiError, type McpAgentCaller } from "./mcp-agent-api";
import type { McpToolDefinition } from "./mcp-tools";

/**
 * MCP tools this fork adds to upstream's (mcp-tools.ts), on upstream's
 * scopes: downloads, meeting materials and cross-meeting knowledge search
 * read with caps:read; adding a material needs caps:upload and, like
 * upstream's write tools, the user's confirmation.
 */

type Json = Record<string, unknown>;

const id = { type: "string", minLength: 5, maxLength: 128 };
const materialId = { type: "string", minLength: 36, maxLength: 36 };
const confirmed = {
	type: "boolean",
	const: true,
	description: "Whether the user approved this exact change",
};

const viewerOf = async (caller: McpAgentCaller) => {
	const { loadMcpViewer } = await import("./mcp-files");
	return loadMcpViewer(caller.userId);
};

const found = <T>(value: T | null, what: string): T => {
	if (value === null)
		throw new McpAgentApiError(404, "NOT_FOUND", `${what} not found`);
	return value;
};

const readTool = (tool: {
	name: string;
	title: string;
	description: string;
	properties: Json;
	required: string[];
	run: (caller: McpAgentCaller, input: Json) => Promise<unknown>;
}): McpToolDefinition => ({
	name: tool.name,
	scope: "caps:read",
	title: tool.title,
	description: tool.description,
	kind: "read",
	inputSchema: {
		type: "object",
		properties: tool.properties,
		required: tool.required,
		additionalProperties: false,
	},
	annotations: {
		readOnlyHint: true,
		destructiveHint: false,
		idempotentHint: true,
		openWorldHint: false,
	},
	run: async (caller, input) => (await tool.run(caller, input)) as Json,
});

const uploadTool = (tool: {
	name: string;
	title: string;
	description: string;
	properties: Json;
	required: string[];
	run: (caller: McpAgentCaller, input: Json) => Promise<unknown>;
}): McpToolDefinition => ({
	name: tool.name,
	scope: "caps:upload",
	title: tool.title,
	description: tool.description,
	kind: "add",
	inputSchema: {
		type: "object",
		properties: { ...tool.properties, confirmed },
		required: [...tool.required, "confirmed"],
		additionalProperties: false,
	},
	annotations: {
		readOnlyHint: false,
		destructiveHint: false,
		idempotentHint: false,
		openWorldHint: false,
	},
	run: async (caller, input) => {
		if (input.confirmed !== true)
			throw new McpAgentApiError(
				400,
				"CONFIRMATION_REQUIRED",
				"Ask the user to approve this exact change, then call again with confirmed set to true",
			);
		return (await tool.run(caller, input)) as Json;
	},
});

export const forkMcpTools: McpToolDefinition[] = [
	readTool({
		name: "caps_download",
		title: "Download a recording",
		description:
			"Get download links (valid for an hour) for one recording you own: the MP4 video and the transcript as WebVTT. Fetch them with an HTTP client such as curl.",
		properties: { id },
		required: ["id"],
		run: async (caller, input) => {
			const { getMcpDownloads } = await import("./mcp-files");
			return found(
				await getMcpDownloads(await viewerOf(caller), String(input.id)),
				"Cap",
			);
		},
	}),
	readTool({
		name: "caps_materials",
		title: "List a recording's materials",
		description:
			"List the documents attached to a recording (slides, PDFs, spreadsheets) with download links valid for an hour. Read their text with caps_material_text.",
		properties: { id },
		required: ["id"],
		run: async (caller, input) => {
			const { listMcpMaterials } = await import("./mcp-files");
			return found(
				await listMcpMaterials(await viewerOf(caller), String(input.id)),
				"Cap",
			);
		},
	}),
	readTool({
		name: "caps_material_text",
		title: "Read a material's text",
		description:
			"Read the text extracted from one material of a recording, 20,000 characters per call. Pass nextOffset back as offset for more.",
		properties: {
			id,
			materialId,
			offset: { type: "integer", minimum: 0 },
		},
		required: ["id", "materialId"],
		run: async (caller, input) => {
			const { getMcpMaterialText } = await import("./mcp-files");
			return found(
				await getMcpMaterialText(await viewerOf(caller), {
					capId: String(input.id),
					materialId: String(input.materialId),
					offset: typeof input.offset === "number" ? input.offset : undefined,
				}),
				"Material",
			);
		},
	}),
	readTool({
		name: "knowledge_search",
		title: "Search across meetings",
		description:
			"Search everything your organization recorded that you can view: transcripts, summaries, materials and slides. Returns matching meetings with snippets and links to the exact moment or page.",
		properties: { query: { type: "string", minLength: 2, maxLength: 300 } },
		required: ["query"],
		run: async (caller, input) => {
			const { searchMcpKnowledge } = await import("./mcp-files");
			return searchMcpKnowledge(await viewerOf(caller), String(input.query));
		},
	}),
	uploadTool({
		name: "caps_material_upload_start",
		title: "Start adding a material",
		description:
			"Get a URL to PUT a document to (PDF, Word, PowerPoint, Excel, HTML, Markdown, text, CSV or JSON, up to 25 MB) for one recording. Upload it, then call caps_material_upload_complete.",
		properties: {
			id,
			fileName: { type: "string", minLength: 1, maxLength: 200 },
			sizeBytes: { type: "integer", minimum: 0 },
		},
		required: ["id", "fileName"],
		run: async (caller, input) => {
			const { createMcpMaterialUpload } = await import("./mcp-files");
			return found(
				await createMcpMaterialUpload(await viewerOf(caller), {
					capId: String(input.id),
					fileName: String(input.fileName),
					sizeBytes:
						typeof input.sizeBytes === "number" ? input.sizeBytes : undefined,
				}),
				"Cap",
			);
		},
	}),
	uploadTool({
		name: "caps_material_upload_complete",
		title: "Finish adding a material",
		description:
			"Call after the file has been PUT to the URL from caps_material_upload_start. Cap reads the document and adds it to the recording's materials and search.",
		properties: {
			id,
			uploadId: { type: "string", minLength: 36, maxLength: 36 },
			fileName: { type: "string", minLength: 1, maxLength: 200 },
		},
		required: ["id", "uploadId", "fileName"],
		run: async (caller, input) => {
			const { completeMcpMaterialUpload } = await import("./mcp-files");
			return found(
				await completeMcpMaterialUpload(await viewerOf(caller), {
					capId: String(input.id),
					uploadId: String(input.uploadId),
					fileName: String(input.fileName),
				}),
				"Cap",
			);
		},
	}),
];
