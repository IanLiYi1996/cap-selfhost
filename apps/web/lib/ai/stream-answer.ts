import type { streamText } from "ai";
import { runWithAiProviders } from "@/lib/ai/run";

type Selection = Parameters<Parameters<typeof runWithAiProviders>[1]>[0];
type StreamResult = ReturnType<typeof streamText>;

const toError = (error: unknown) =>
	error instanceof Error ? error : new Error(String(error));

/** Sent while tools run and no text flows, so CloudFront's 60 s read timeout
 * does not cut the answer off. Clients drop it; it is never saved. */
export const KEEPALIVE = "\u200b";
const KEEPALIVE_INTERVAL_MS = 15_000;

/** Events that show the provider accepted the request and is answering. */
const COMMITTED = new Set([
	"text-delta",
	"tool-input-start",
	"tool-call",
	"reasoning-start",
	"reasoning-delta",
]);

/**
 * Stream a model's answer as plain text. The stream is read ahead until the
 * provider has visibly started (text or a tool call), so a provider that
 * fails before answering falls through to the next one before any byte
 * reaches the client. `onDone` gets the whole answer once it has been sent;
 * `onClose` runs however the stream ends.
 */
export async function streamAnswer(options: {
	label: string;
	run: (selection: Selection) => StreamResult;
	onDone?: (answer: string) => Promise<void>;
	onClose?: () => void;
	headers?: Record<string, string>;
}): Promise<Response | null> {
	let closed = false;
	const close = () => {
		if (closed) return;
		closed = true;
		options.onClose?.();
	};

	const upstream = await runWithAiProviders("chat-streaming", (selection) => {
		const reader = options.run(selection).fullStream.getReader();
		const buffered: string[] = [];
		const readAhead = async () => {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) throw new Error(`${options.label} stream produced no text`);
				if (value.type === "error") throw toError(value.error);
				if (value.type === "abort")
					throw new Error(value.reason ?? `${options.label} stream aborted`);
				if (value.type === "text-delta" && value.text)
					buffered.push(value.text);
				if (COMMITTED.has(value.type)) return { reader, buffered };
			}
		};
		return readAhead();
	}).catch((error) => {
		console.error(`[${options.label}] upstream error`, error);
		return null;
	});
	if (!upstream) {
		close();
		return null;
	}

	const encoder = new TextEncoder();
	let answer = "";
	let timer: ReturnType<typeof setInterval> | null = null;
	const stream = new ReadableStream<Uint8Array>({
		start(controller) {
			let lastSent = Date.now();
			const send = (text: string) => {
				controller.enqueue(encoder.encode(text));
				lastSent = Date.now();
			};
			timer = setInterval(() => {
				if (Date.now() - lastSent >= KEEPALIVE_INTERVAL_MS) send(KEEPALIVE);
			}, KEEPALIVE_INTERVAL_MS / 3);
			const stop = () => {
				if (timer) clearInterval(timer);
				timer = null;
				close();
			};

			for (const text of upstream.buffered) {
				answer += text;
				send(text);
			}
			const pump = (): Promise<void> =>
				upstream.reader.read().then(async ({ done, value }) => {
					if (done) {
						stop();
						if (answer.trim()) await options.onDone?.(answer);
						controller.close();
						return;
					}
					if (value.type === "error") throw toError(value.error);
					if (value.type === "abort")
						throw new Error(value.reason ?? `${options.label} stream aborted`);
					if (value.type === "text-delta" && value.text) {
						answer += value.text;
						send(value.text);
					}
					return pump();
				});
			return pump().catch((error) => {
				stop();
				controller.error(error);
			});
		},
		cancel(reason) {
			if (timer) clearInterval(timer);
			close();
			upstream.reader.cancel(reason).catch(() => undefined);
		},
	});

	return new Response(stream, {
		headers: {
			"Content-Type": "text/plain; charset=utf-8",
			"Cache-Control": "no-store",
			...options.headers,
		},
	});
}
