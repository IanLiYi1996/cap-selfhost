import { createServer, type RequestListener, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import {
	addressProblem,
	classifyAddress,
	requestTimeoutMs,
	serviceRequest,
	TranscriptionServiceError,
} from "@/lib/transcription/service-http";

const servers: Server[] = [];
const serve = async (listener: RequestListener) => {
	const server = createServer(listener);
	servers.push(server);
	await new Promise<void>((resolve) =>
		server.listen(0, "127.0.0.1", () => resolve()),
	);
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
};

afterEach(async () => {
	await Promise.all(
		servers.splice(0).map((server) => {
			server.closeAllConnections();
			return new Promise((resolve) => server.close(resolve));
		}),
	);
});

const classify = () => "private" as const;
const failure = async (promise: Promise<unknown>) => {
	const error = await promise.then(
		() => null,
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(TranscriptionServiceError);
	return error as TranscriptionServiceError;
};
const get = (url: string, extra = {}) =>
	serviceRequest({ url, method: "GET", timeoutMs: 5000, classify, ...extra });

describe("classifyAddress", () => {
	it.each([
		["8.8.8.8", "public"],
		["2606:4700::1111", "public"],
		["10.0.0.1", "private"],
		["172.16.0.1", "private"],
		["192.168.1.1", "private"],
		["fd12::1", "private"],
		["127.0.0.1", "blocked"],
		["::1", "blocked"],
		["169.254.169.254", "blocked"],
		["169.254.170.2", "blocked"],
		["fe80::1", "blocked"],
		["fd00:ec2::254", "blocked"],
		["100.64.0.1", "blocked"],
		["0.0.0.0", "blocked"],
		["::ffff:127.0.0.1", "blocked"],
		["::ffff:169.254.169.254", "blocked"],
		["not-an-address", "blocked"],
	])("%s is %s", (address, expected) => {
		expect(classifyAddress(address)).toBe(expected);
	});
});

describe("addressProblem", () => {
	it("allows http only when every address is private", () => {
		expect(addressProblem(["10.0.0.1", "10.0.0.2"], "http:")).toBeNull();
		expect(addressProblem(["8.8.8.8"], "http:")).toMatch(/https/);
		expect(addressProblem(["8.8.8.8"], "https:")).toBeNull();
		expect(addressProblem(["10.0.0.1"], "https:")).toBeNull();
	});

	it("refuses a name with any blocked address or a public and private mix", () => {
		expect(addressProblem(["8.8.8.8", "127.0.0.1"], "https:")).toMatch(
			/not allowed/,
		);
		expect(addressProblem(["10.0.0.1", "fd00:ec2::254"], "http:")).toMatch(
			/not allowed/,
		);
		expect(addressProblem(["8.8.8.8", "10.0.0.1"], "https:")).toMatch(
			/not allowed/,
		);
		expect(addressProblem([], "https:")).toMatch(/not allowed/);
	});
});

describe("serviceRequest", () => {
	it("refuses this machine, by address and by name, without connecting", async () => {
		let requests = 0;
		const url = await serve((_, response) => {
			requests++;
			response.end("ok");
		});
		for (const target of [url, url.replace("127.0.0.1", "localhost")]) {
			const error = await failure(
				serviceRequest({ url: target, method: "GET", timeoutMs: 5000 }),
			);
			expect(error.retryable).toBe(false);
		}
		expect(requests).toBe(0);
	});

	it("returns the body, and connects by name", async () => {
		const url = await serve((_, response) => {
			response.setHeader("x-test", "1");
			response.end("你好");
		});
		const response = await get(url.replace("127.0.0.1", "localhost"));
		expect(response.status).toBe(200);
		expect(response.text).toBe("你好");
		expect(response.headers.get("x-test")).toBe("1");
	});

	it("does not follow redirects", async () => {
		let reached = false;
		const target = await serve((_, response) => {
			reached = true;
			response.end();
		});
		const url = await serve((_, response) => {
			response.writeHead(302, { location: target }).end();
		});
		const error = await failure(get(url));
		expect(error.retryable).toBe(false);
		expect(error.status).toBe(302);
		expect(reached).toBe(false);
	});

	it.each([
		[408, true],
		[429, true],
		[500, true],
		[503, true],
		[400, false],
		[401, false],
		[404, false],
	])("status %s is retryable: %s", async (status, retryable) => {
		const url = await serve((_, response) => {
			response.writeHead(status, { "retry-after": "7" }).end("no");
		});
		const error = await failure(get(url));
		expect(error.retryable).toBe(retryable);
		expect(error.status).toBe(status);
		expect(error.retryAfterMs).toBe(7000);
		expect(error.message).toContain(String(status));
	});

	it("can retry a dropped connection", async () => {
		const url = await serve((request) => request.socket.destroy());
		const error = await failure(get(url));
		expect(error.retryable).toBe(true);
		expect(error.status).toBeNull();
	});

	it("can retry after a timeout", async () => {
		const url = await serve(() => {});
		const error = await failure(get(url, { timeoutMs: 50 }));
		expect(error.retryable).toBe(true);
		expect(error.message).toMatch(/did not answer/);
	});

	it("keeps the key out of errors and shortens the body", async () => {
		const secret = "sk-very-secret-key";
		const url = await serve((request, response) => {
			response
				.writeHead(401)
				.end(`Bad ${request.headers.authorization} ${"x".repeat(1000)}`);
		});
		const error = await failure(
			get(url, { secret, headers: { authorization: `Bearer ${secret}` } }),
		);
		expect(error.message).toContain("[redacted]");
		expect(error.message).not.toContain(secret);
		expect(error.message.length).toBeLessThan(360);
	});

	it("stops reading a response over 100 MB", async () => {
		const url = await serve((_, response) => {
			response.on("error", () => {});
			const block = Buffer.alloc(8 * 1024 * 1024);
			let sent = 0;
			const send = () => {
				if (sent++ >= 16) return response.end();
				response.write(block, send);
			};
			send();
		});
		const error = await failure(get(url));
		expect(error.retryable).toBe(false);
		expect(error.message).toMatch(/too large/);
	});
});

describe("requestTimeoutMs", () => {
	it("is twice the recording, from 10 minutes to 4 hours", () => {
		expect(requestTimeoutMs(60)).toBe(600_000);
		expect(requestTimeoutMs(3600)).toBe(7_200_000);
		expect(requestTimeoutMs(36_000)).toBe(14_400_000);
	});
});
