import { readFile } from "node:fs/promises";
import path from "node:path";
import {
	BedrockAgentCoreClient,
	InvokeCodeInterpreterCommand,
	StartCodeInterpreterSessionCommand,
	StopCodeInterpreterSessionCommand,
	type ToolName,
} from "@aws-sdk/client-bedrock-agentcore";
import { serverEnv } from "@cap/env";
import { type ResolvedImage, toResolvedImage } from "./images";

/**
 * run_python: an Amazon Bedrock AgentCore Code Interpreter session in
 * SANDBOX network mode, so code has no internet and no AWS credentials. It
 * sees only the inputs the Q&A tools pass it, which are already limited to
 * what the asking user may see.
 */

export const PYTHON = {
	SESSION_TIMEOUT_SECONDS: 900,
	RUN_TIMEOUT_MS: 150_000,
	MAX_RUNS: 6,
	MAX_OUTPUT_FILE_BYTES: 25 * 1024 * 1024,
	MAX_INPUT_BYTES: 4 * 1024 * 1024,
	STDOUT_CHARS: 6_000,
	STDERR_CHARS: 2_000,
	IMAGES_TO_MODEL: 3,
};

const FONT_PATH = "fonts/cap-cjk.otf";

/** Runs before every snippet: a clean output/ and Chinese-capable charts. */
const PRELUDE = `
import os as _cap_os, shutil as _cap_shutil
_cap_shutil.rmtree("output", ignore_errors=True)
_cap_os.makedirs("output", exist_ok=True)
try:
    import matplotlib as _cap_mpl
    _cap_mpl.use("Agg")
    from matplotlib import font_manager as _cap_fm
    _cap_fm.fontManager.addfont("${FONT_PATH}")
    _cap_mpl.rcParams["font.family"] = ["Noto Sans CJK SC", "DejaVu Sans"]
    _cap_mpl.rcParams["axes.unicode_minus"] = False
except Exception:
    pass
`;

export const isPythonEnabled = () => Boolean(serverEnv().CODE_INTERPRETER_ID);

let fontBytes: Promise<Uint8Array> | null = null;
const loadFont = () => {
	fontBytes ??= readFile(
		path.join(
			process.cwd(),
			"lib",
			"artifacts",
			"fonts",
			"NotoSansSC-Subset.otf",
		),
	).then((buffer) => new Uint8Array(buffer));
	return fontBytes;
};

type ToolResult = {
	content?: {
		type?: string;
		text?: string;
		name?: string;
		uri?: string;
		resource?: { uri?: string; blob?: Uint8Array; text?: string };
	}[];
	structuredContent?: { stdout?: string; stderr?: string; exitCode?: number };
	isError?: boolean;
};

export type PythonFile = { name: string; data: Uint8Array };

export type PythonRun = {
	exitCode: number | null;
	stdout: string;
	stderr: string;
	images: { name: string; image: ResolvedImage }[];
	files: PythonFile[];
	error?: string;
};

const safeName = (name: string) =>
	(name.split(/[\\/]/).pop() ?? "")
		.replace(/[^\p{L}\p{N}._-]+/gu, "_")
		.replace(/^\.+/, "")
		.slice(0, 120) || "input.txt";

const tail = (text: string, max: number) =>
	text.length > max ? `…${text.slice(-max)}` : text;

export class PythonSandbox {
	private readonly client: BedrockAgentCoreClient;
	private readonly codeInterpreterId: string;
	private session: Promise<string> | null = null;
	runs = 0;
	/** Images produced so far, by file name, for create_document refs. */
	readonly images = new Map<string, ResolvedImage>();

	constructor() {
		const env = serverEnv();
		if (!env.CODE_INTERPRETER_ID)
			throw new Error("CODE_INTERPRETER_ID is not set");
		this.codeInterpreterId = env.CODE_INTERPRETER_ID;
		this.client = new BedrockAgentCoreClient({ region: env.CAP_AWS_REGION });
	}

	private async invoke(
		sessionId: string,
		name: ToolName,
		args: Record<string, unknown>,
		signal?: AbortSignal,
	): Promise<ToolResult> {
		const response = await this.client.send(
			new InvokeCodeInterpreterCommand({
				codeInterpreterIdentifier: this.codeInterpreterId,
				sessionId,
				name,
				arguments: args as never,
			}),
			{ abortSignal: signal },
		);
		let result: ToolResult = {};
		for await (const event of response.stream ?? []) {
			const value = (event as { result?: ToolResult }).result;
			if (value) result = value;
		}
		return result;
	}

	private start(): Promise<string> {
		this.session ??= (async () => {
			const { sessionId } = await this.client.send(
				new StartCodeInterpreterSessionCommand({
					codeInterpreterIdentifier: this.codeInterpreterId,
					sessionTimeoutSeconds: PYTHON.SESSION_TIMEOUT_SECONDS,
				}),
			);
			if (!sessionId) throw new Error("Code Interpreter returned no session");
			await this.invoke(sessionId, "writeFiles", {
				content: [{ path: FONT_PATH, blob: await loadFont() }],
			});
			return sessionId;
		})().catch((error) => {
			this.session = null;
			throw error;
		});
		return this.session;
	}

	async run(
		code: string,
		inputs: readonly { name: string; content: string }[] = [],
	): Promise<PythonRun> {
		this.runs += 1;
		const signal = AbortSignal.timeout(PYTHON.RUN_TIMEOUT_MS);
		const sessionId = await this.start();

		if (inputs.length > 0) {
			await this.invoke(
				sessionId,
				"writeFiles",
				{
					content: inputs.map((input) => ({
						path: `input/${safeName(input.name)}`,
						text: input.content,
					})),
				},
				signal,
			);
		}

		const executed = await this.invoke(
			sessionId,
			"executeCode",
			{ language: "python", code: `${PRELUDE}\n${code}` },
			signal,
		);
		const structured = executed.structuredContent ?? {};
		const stdout =
			structured.stdout ??
			(executed.content ?? []).map((part) => part.text ?? "").join("\n");

		const listed = await this.invoke(
			sessionId,
			"listFiles",
			{ directoryPath: "output" },
			signal,
		);
		const names = (listed.content ?? [])
			.flatMap((part) =>
				part.type === "resource_link" && part.name ? [part.name] : [],
			)
			.slice(0, 20);
		const read =
			names.length > 0
				? await this.invoke(
						sessionId,
						"readFiles",
						{ paths: names.map((name) => `output/${name}`) },
						signal,
					)
				: { content: [] };

		const images: PythonRun["images"] = [];
		const files: PythonFile[] = [];
		for (const part of read.content ?? []) {
			const blob = part.resource?.blob;
			const uri = part.resource?.uri ?? "";
			const name = safeName(decodeURIComponent(uri.split("/").pop() ?? ""));
			if (!blob || blob.byteLength > PYTHON.MAX_OUTPUT_FILE_BYTES) continue;
			const data = new Uint8Array(blob);
			const image = /\.(png|jpe?g)$/i.test(name) ? toResolvedImage(data) : null;
			if (image) {
				this.images.set(name, image);
				images.push({ name, image });
			} else {
				files.push({ name, data });
			}
		}

		return {
			exitCode:
				typeof structured.exitCode === "number" ? structured.exitCode : null,
			stdout: tail(stdout, PYTHON.STDOUT_CHARS),
			stderr: tail(structured.stderr ?? "", PYTHON.STDERR_CHARS),
			images,
			files,
			...(executed.isError ? { error: "The code raised an error." } : {}),
		};
	}

	async close() {
		const pending = this.session;
		this.session = null;
		if (!pending) return;
		const sessionId = await pending.catch(() => null);
		if (!sessionId) return;
		await this.client
			.send(
				new StopCodeInterpreterSessionCommand({
					codeInterpreterIdentifier: this.codeInterpreterId,
					sessionId,
				}),
			)
			.catch(() => undefined);
	}
}
