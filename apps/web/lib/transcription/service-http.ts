import { promises as dns, type LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { isPrivateAddress } from "@cap/web-backend/src/S3Buckets/PublicAddress";

export type AddressClass = "public" | "private" | "blocked";
export type AddressPolicy = (address: string) => AddressClass;

const ownNetwork = new BlockList();
ownNetwork.addSubnet("10.0.0.0", 8, "ipv4");
ownNetwork.addSubnet("172.16.0.0", 12, "ipv4");
ownNetwork.addSubnet("192.168.0.0", 16, "ipv4");
ownNetwork.addSubnet("fc00::", 7, "ipv6");

// EC2 serves instance credentials here, inside the private IPv6 range.
const instanceMetadata = new BlockList();
instanceMetadata.addSubnet("fd00:ec2::", 32, "ipv6");

export function classifyAddress(address: string): AddressClass {
	const version = isIP(address);
	if (version === 0) return "blocked";
	const family = version === 4 ? "ipv4" : "ipv6";
	if (instanceMetadata.check(address, family)) return "blocked";
	if (ownNetwork.check(address, family)) return "private";
	return isPrivateAddress(address) ? "blocked" : "public";
}

export function addressProblem(
	addresses: string[],
	protocol: string,
	classify: AddressPolicy = classifyAddress,
): string | null {
	const classes = new Set(addresses.map(classify));
	if (classes.size !== 1 || classes.has("blocked")) {
		return "The service address is not allowed";
	}
	if (protocol !== "https:" && classes.has("public")) {
		return "A service on the internet must use https";
	}
	return null;
}

export class TranscriptionServiceError extends Error {
	readonly retryable: boolean;
	readonly status: number | null;
	readonly retryAfterMs: number | null;

	constructor(
		message: string,
		details: {
			retryable: boolean;
			status?: number | null;
			retryAfterMs?: number | null;
		},
	) {
		super(message);
		this.name = "TranscriptionServiceError";
		this.retryable = details.retryable;
		this.status = details.status ?? null;
		this.retryAfterMs = details.retryAfterMs ?? null;
	}
}

const MAX_RESPONSE_BYTES = 100 * 1024 * 1024;
const MAX_ERROR_TEXT = 300;
const SOCKET_KEEP_ALIVE_MS = 60_000;

const refused = (message: string, status?: number) =>
	new TranscriptionServiceError(message, { retryable: false, status });

async function allowedAddresses(
	url: URL,
	classify: AddressPolicy,
): Promise<LookupAddress[]> {
	const host = url.hostname.replace(/^\[|\]$/g, "");
	const family = isIP(host);
	let addresses: LookupAddress[];
	if (family) {
		addresses = [{ address: host, family }];
	} else {
		try {
			addresses = await dns.lookup(host, { all: true });
		} catch {
			throw new TranscriptionServiceError(
				`The service address ${host} was not found`,
				{ retryable: true },
			);
		}
	}
	const problem = addressProblem(
		addresses.map((entry) => entry.address),
		url.protocol,
		classify,
	);
	if (problem) throw refused(problem);
	return addresses;
}

const lookupIn =
	(addresses: LookupAddress[]): LookupFunction =>
	(_hostname, options, callback) => {
		if (options.all) return callback(null, addresses as never, 0);
		const [first] = addresses;
		if (!first) return callback(new Error("No address"), "", 0);
		callback(null, first.address, first.family);
	};

async function encodeBody(body: FormData | Uint8Array | string | undefined) {
	if (body === undefined) return { bytes: null, contentType: null };
	if (body instanceof FormData) {
		const encoded = new Response(body);
		return {
			bytes: Buffer.from(await encoded.arrayBuffer()),
			contentType: encoded.headers.get("content-type"),
		};
	}
	return { bytes: Buffer.from(body as Uint8Array), contentType: null };
}

function retryAfter(value: string | undefined): number | null {
	if (!value) return null;
	const seconds = Number(value);
	if (Number.isFinite(seconds)) return seconds >= 0 ? seconds * 1000 : null;
	const at = Date.parse(value);
	return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

export const withoutSecret = (
	text: string,
	secret: string | null | undefined,
) => (secret ? text.replaceAll(secret, "[redacted]") : text);

function statusError(
	response: IncomingMessage,
	text: string,
	secret: string | null | undefined,
) {
	const status = response.statusCode ?? 0;
	const safe = withoutSecret(text, secret)
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, MAX_ERROR_TEXT);
	return new TranscriptionServiceError(
		`The service answered ${status}${safe ? `: ${safe}` : ""}`,
		{
			retryable: status === 408 || status === 429 || status >= 500,
			status,
			retryAfterMs: retryAfter(response.headers["retry-after"]),
		},
	);
}

/** Resolves for 2xx only, and never follows a redirect. */
export async function serviceRequest(params: {
	url: string;
	method: "GET" | "POST" | "PUT";
	headers?: Record<string, string>;
	body?: FormData | Uint8Array | string;
	timeoutMs: number;
	/** Taken out of error messages. */
	secret?: string | null;
	/** Only tests replace this, to reach a server on this machine. */
	classify?: AddressPolicy;
}): Promise<{ status: number; headers: Headers; text: string }> {
	const url = new URL(params.url);
	const addresses = await allowedAddresses(
		url,
		params.classify ?? classifyAddress,
	);
	const { bytes, contentType } = await encodeBody(params.body);
	const send = url.protocol === "https:" ? httpsRequest : httpRequest;

	return new Promise((resolve, reject) => {
		const request = send(url, {
			method: params.method,
			agent: false,
			lookup: lookupIn(addresses),
			headers: {
				"user-agent": "Cap",
				"accept-encoding": "identity",
				...(contentType ? { "content-type": contentType } : {}),
				...(bytes ? { "content-length": String(bytes.length) } : {}),
				...params.headers,
			},
		});
		const fail = (error: TranscriptionServiceError) => {
			clearTimeout(timer);
			reject(error);
			request.destroy();
		};
		const dropped = () =>
			fail(
				new TranscriptionServiceError(
					"The connection to the service was lost",
					{ retryable: true },
				),
			);
		const timer = setTimeout(
			() =>
				fail(
					new TranscriptionServiceError(
						`The service did not answer within ${Math.round(params.timeoutMs / 1000)} seconds`,
						{ retryable: true },
					),
				),
			params.timeoutMs,
		);
		// A long recording leaves the connection silent for minutes, and a NAT
		// gateway forgets connections that are idle for 350 seconds.
		request.setSocketKeepAlive(true, SOCKET_KEEP_ALIVE_MS);
		request.on("error", dropped);
		request.on("response", (response) => {
			const chunks: Buffer[] = [];
			let size = 0;
			response.on("data", (chunk: Buffer) => {
				size += chunk.length;
				if (size > MAX_RESPONSE_BYTES) {
					return fail(refused("The service's response is too large"));
				}
				chunks.push(chunk);
			});
			response.on("error", dropped);
			response.on("aborted", dropped);
			response.on("end", () => {
				if (!response.complete) return dropped();
				clearTimeout(timer);
				const text = Buffer.concat(chunks).toString("utf8");
				const status = response.statusCode ?? 0;
				if (status < 200 || status >= 300) {
					return fail(statusError(response, text, params.secret));
				}
				const headers = new Headers();
				for (const [name, value] of Object.entries(response.headers)) {
					if (value !== undefined) headers.set(name, String(value));
				}
				resolve({ status, headers, text });
			});
		});
		request.end(bytes ?? undefined);
	});
}

export function requestTimeoutMs(durationSeconds: number): number {
	return Math.min(
		4 * 60 * 60 * 1000,
		Math.max(10 * 60 * 1000, 2 * durationSeconds * 1000),
	);
}

export function parseServiceJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw refused("The service did not return JSON");
	}
}
