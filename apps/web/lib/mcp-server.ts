import "server-only";

import type { User } from "@cap/web-domain";
import {
	RESOURCE_MIME_TYPE,
	registerAppResource,
	registerAppTool,
} from "@modelcontextprotocol/ext-apps/server";
import {
	createMcpHandler,
	fromJsonSchema,
	McpServer,
} from "@modelcontextprotocol/server";

const cardUri = "ui://cap/recording-card.html";
const readOnly = {
	readOnlyHint: true,
	destructiveHint: false,
	idempotentHint: true,
	openWorldHint: false,
};

const result = (value: Record<string, unknown>) => ({
	content: [{ type: "text" as const, text: JSON.stringify(value) }],
	structuredContent: value,
});

const failure = (error: unknown) => {
	const shown =
		error instanceof Error &&
		(error.name === "McpToolError" ||
			/^(Invalid cursor|Search must|Query must)/.test(error.message));
	if (!shown) console.error("[mcp] tool failed", error);
	return {
		content: [
			{
				type: "text" as const,
				text: shown
					? (error as Error).message
					: "Cap could not complete this request",
			},
		],
		isError: true,
	};
};

const notFound = (what = "Cap") =>
	failure(
		Object.assign(new Error(`${what} not found`), { name: "McpToolError" }),
	);

const writes = {
	readOnlyHint: false,
	destructiveHint: false,
	idempotentHint: false,
	openWorldHint: false,
};

const idProperty = { type: "string", minLength: 5, maxLength: 128 } as const;

export const createCapMcpServer = (
	userId: User.UserId,
	scopes: readonly string[] = ["caps:read"],
) => {
	const server = new McpServer({ name: "Cap", version: "1.0.0" });
	server.registerTool(
		"caps_list",
		{
			title: "List Cap recordings",
			description:
				"Find recordings in your owned Cap library by title. Returns up to 20 recordings and a cursor for the next page.",
			inputSchema: fromJsonSchema<{ search?: string; cursor?: string }>({
				type: "object",
				properties: {
					search: { type: "string", maxLength: 80 },
					cursor: { type: "string", maxLength: 1_024 },
				},
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "List Cap recordings" },
		},
		async (input) => {
			try {
				const { listMcpCaps } = await import("./mcp-data");
				return result(await listMcpCaps(userId, input));
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_get",
		{
			title: "Get a Cap recording",
			description:
				"Get title, duration, status, and share URL for one recording you own.",
			inputSchema: fromJsonSchema<{ id: string }>({
				type: "object",
				properties: { id: { type: "string", minLength: 5, maxLength: 128 } },
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Get a Cap recording" },
		},
		async ({ id }) => {
			try {
				const { getMcpCap } = await import("./mcp-data");
				const cap = await getMcpCap(userId, id);
				return cap ? result(cap) : failure(new Error("Cap not found"));
			} catch (error) {
				return failure(error);
			}
		},
	);
	registerAppTool(
		server,
		"caps_context",
		{
			title: "Read a Cap recording",
			description:
				"Read the summary and up to 30 timestamped transcript cues from one recording you own. Optional query filters cues in that recording.",
			inputSchema: fromJsonSchema<{ id: string; query?: string }>({
				type: "object",
				properties: {
					id: { type: "string", minLength: 5, maxLength: 128 },
					query: { type: "string", maxLength: 80 },
				},
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Read a Cap recording" },
			_meta: { ui: { resourceUri: cardUri }, "openai/outputTemplate": cardUri },
		},
		async ({ id, query }) => {
			try {
				const { getMcpCapContext } = await import("./mcp-data");
				const context = await getMcpCapContext(userId, id, query);
				return context ? result(context) : failure(new Error("Cap not found"));
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_transcript",
		{
			title: "Read a recording's full transcript",
			description:
				"Read the whole timestamped transcript of one recording you own, up to 400 cues per call. Pass nextOffset back as offset for the next page.",
			inputSchema: fromJsonSchema<{
				id: string;
				offset?: number;
				limit?: number;
			}>({
				type: "object",
				properties: {
					id: idProperty,
					offset: { type: "integer", minimum: 0 },
					limit: { type: "integer", minimum: 1, maximum: 400 },
				},
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Read a recording's full transcript" },
		},
		async ({ id, offset, limit }) => {
			try {
				const { getMcpCapTranscript } = await import("./mcp-data");
				const transcript = await getMcpCapTranscript(userId, id, {
					offset,
					limit,
				});
				return transcript ? result(transcript) : notFound();
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_download",
		{
			title: "Download a recording",
			description:
				"Get download links (valid for an hour) for one recording you own: the MP4 video and the transcript as WebVTT. Fetch them with an HTTP client such as curl.",
			inputSchema: fromJsonSchema<{ id: string }>({
				type: "object",
				properties: { id: idProperty },
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Download a recording" },
		},
		async ({ id }) => {
			try {
				const { getMcpDownloads, loadMcpViewer } = await import("./mcp-files");
				const downloads = await getMcpDownloads(
					await loadMcpViewer(userId),
					id,
				);
				return downloads ? result(downloads) : notFound();
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_materials",
		{
			title: "List a recording's materials",
			description:
				"List the documents attached to a recording (slides, PDFs, spreadsheets) with download links valid for an hour. Read their text with caps_material_text.",
			inputSchema: fromJsonSchema<{ id: string }>({
				type: "object",
				properties: { id: idProperty },
				required: ["id"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "List a recording's materials" },
		},
		async ({ id }) => {
			try {
				const { listMcpMaterials, loadMcpViewer } = await import("./mcp-files");
				const materials = await listMcpMaterials(
					await loadMcpViewer(userId),
					id,
				);
				return materials ? result(materials) : notFound();
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"caps_material_text",
		{
			title: "Read a material's text",
			description:
				"Read the text extracted from one material of a recording, 20,000 characters per call. Pass nextOffset back as offset for more.",
			inputSchema: fromJsonSchema<{
				id: string;
				materialId: string;
				offset?: number;
			}>({
				type: "object",
				properties: {
					id: idProperty,
					materialId: { type: "string", minLength: 36, maxLength: 36 },
					offset: { type: "integer", minimum: 0 },
				},
				required: ["id", "materialId"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Read a material's text" },
		},
		async ({ id, materialId, offset }) => {
			try {
				const { getMcpMaterialText, loadMcpViewer } = await import(
					"./mcp-files"
				);
				const text = await getMcpMaterialText(await loadMcpViewer(userId), {
					capId: id,
					materialId,
					offset,
				});
				return text ? result(text) : notFound("Material");
			} catch (error) {
				return failure(error);
			}
		},
	);
	server.registerTool(
		"knowledge_search",
		{
			title: "Search across meetings",
			description:
				"Search everything your organization recorded that you can view: transcripts, summaries, materials and slides. Returns matching meetings with snippets and links to the exact moment or page.",
			inputSchema: fromJsonSchema<{ query: string }>({
				type: "object",
				properties: { query: { type: "string", minLength: 2, maxLength: 300 } },
				required: ["query"],
				additionalProperties: false,
			}),
			annotations: { ...readOnly, title: "Search across meetings" },
		},
		async ({ query }) => {
			try {
				const { searchMcpKnowledge, loadMcpViewer } = await import(
					"./mcp-files"
				);
				return result(
					await searchMcpKnowledge(await loadMcpViewer(userId), query),
				);
			} catch (error) {
				return failure(error);
			}
		},
	);
	if (scopes.includes("caps:write")) {
		server.registerTool(
			"caps_upload_start",
			{
				title: "Start uploading a recording",
				description:
					"Create a new recording and get a URL to PUT the video file to (MP4, MOV and other common formats; valid for an hour). Upload with the returned curl command, then call caps_upload_complete. Cap then transcodes, transcribes and summarizes it.",
				inputSchema: fromJsonSchema<{ title?: string }>({
					type: "object",
					properties: { title: { type: "string", maxLength: 255 } },
					additionalProperties: false,
				}),
				annotations: { ...writes, title: "Start uploading a recording" },
			},
			async ({ title }) => {
				try {
					const { createMcpUpload, loadMcpViewer } = await import(
						"./mcp-files"
					);
					return result(
						await createMcpUpload(await loadMcpViewer(userId), { title }),
					);
				} catch (error) {
					return failure(error);
				}
			},
		);
		server.registerTool(
			"caps_upload_complete",
			{
				title: "Finish uploading a recording",
				description:
					"Call after the file has been PUT to the URL from caps_upload_start. Starts processing; follow progress with caps_get.",
				inputSchema: fromJsonSchema<{ id: string }>({
					type: "object",
					properties: { id: idProperty },
					required: ["id"],
					additionalProperties: false,
				}),
				annotations: { ...writes, title: "Finish uploading a recording" },
			},
			async ({ id }) => {
				try {
					const { completeMcpUpload, loadMcpViewer } = await import(
						"./mcp-files"
					);
					const done = await completeMcpUpload(await loadMcpViewer(userId), id);
					return done ? result(done) : notFound("Upload");
				} catch (error) {
					return failure(error);
				}
			},
		);
		server.registerTool(
			"caps_material_upload_start",
			{
				title: "Start adding a material",
				description:
					"Get a URL to PUT a document to (PDF, Word, PowerPoint, Excel, HTML, Markdown, text, CSV or JSON, up to 25 MB) for one recording. Upload it, then call caps_material_upload_complete.",
				inputSchema: fromJsonSchema<{
					id: string;
					fileName: string;
					sizeBytes?: number;
				}>({
					type: "object",
					properties: {
						id: idProperty,
						fileName: { type: "string", minLength: 1, maxLength: 200 },
						sizeBytes: { type: "integer", minimum: 0 },
					},
					required: ["id", "fileName"],
					additionalProperties: false,
				}),
				annotations: { ...writes, title: "Start adding a material" },
			},
			async ({ id, fileName, sizeBytes }) => {
				try {
					const { createMcpMaterialUpload, loadMcpViewer } = await import(
						"./mcp-files"
					);
					const upload = await createMcpMaterialUpload(
						await loadMcpViewer(userId),
						{ capId: id, fileName, sizeBytes },
					);
					return upload ? result(upload) : notFound();
				} catch (error) {
					return failure(error);
				}
			},
		);
		server.registerTool(
			"caps_material_upload_complete",
			{
				title: "Finish adding a material",
				description:
					"Call after the file has been PUT to the URL from caps_material_upload_start. Cap reads the document and adds it to the recording's materials and search.",
				inputSchema: fromJsonSchema<{
					id: string;
					uploadId: string;
					fileName: string;
				}>({
					type: "object",
					properties: {
						id: idProperty,
						uploadId: { type: "string", minLength: 36, maxLength: 36 },
						fileName: { type: "string", minLength: 1, maxLength: 200 },
					},
					required: ["id", "uploadId", "fileName"],
					additionalProperties: false,
				}),
				annotations: { ...writes, title: "Finish adding a material" },
			},
			async ({ id, uploadId, fileName }) => {
				try {
					const { completeMcpMaterialUpload, loadMcpViewer } = await import(
						"./mcp-files"
					);
					const done = await completeMcpMaterialUpload(
						await loadMcpViewer(userId),
						{ capId: id, uploadId, fileName },
					);
					return done ? result(done) : notFound();
				} catch (error) {
					return failure(error);
				}
			},
		);
	}
	registerAppResource(server, "Cap recording card", cardUri, {}, async () => {
		const { default: card } = await import("./mcp-card-html.json");
		return {
			contents: [
				{ uri: cardUri, mimeType: RESOURCE_MIME_TYPE, text: card.html },
			],
		};
	});
	return server;
};

export const capMcpHandler = createMcpHandler(
	({ authInfo }) => {
		const userId = authInfo?.extra?.userId;
		if (typeof userId !== "string") throw new Error("Missing Cap user");
		const scopes = authInfo?.extra?.scopes;
		return createCapMcpServer(
			userId as User.UserId,
			Array.isArray(scopes) ? scopes : ["caps:read"],
		);
	},
	{ maxSubscriptions: 0 },
);
