import { beforeEach, describe, expect, it, vi } from "vitest";

const { env, send } = vi.hoisted(() => ({
	env: { current: {} as Record<string, string | undefined> },
	send: vi.fn(),
}));

vi.mock("@cap/env", () => ({ serverEnv: () => env.current, buildEnv: {} }));
vi.mock("@aws-sdk/client-ecs", () => ({
	ECSClient: class {
		send = send;
	},
	RunTaskCommand: class {
		constructor(readonly input: unknown) {}
	},
}));

import { isMediaTaskConfigured, startMediaTask } from "@/lib/media-tasks";
import { isTranscriptionConfigured } from "@/lib/transcription/configured";

const MEDIA_TASK_ENV = {
	MEDIA_TASK_CLUSTER_ARN: "arn:cluster",
	MEDIA_TASK_DEFINITION_ARN: "arn:taskdef",
	MEDIA_TASK_SUBNET_IDS: "subnet-1, subnet-2",
	MEDIA_TASK_SECURITY_GROUP_ID: "sg-1",
};

const TASK = {
	bucket: "bucket",
	inputKey: "in.mp4",
	outputKey: "out.json",
	mode: "keyframes",
	environment: { FRAMES_PREFIX: "frames/" },
} as const;

beforeEach(() => {
	env.current = {};
	send.mockReset();
});

describe("isMediaTaskConfigured", () => {
	it("needs all four settings", () => {
		env.current = MEDIA_TASK_ENV;
		expect(isMediaTaskConfigured()).toBe(true);
		for (const name of Object.keys(MEDIA_TASK_ENV)) {
			env.current = { ...MEDIA_TASK_ENV, [name]: undefined };
			expect(isMediaTaskConfigured()).toBe(false);
		}
	});
});

describe("isTranscriptionConfigured", () => {
	it("does not count media tasks as a transcription service", () => {
		env.current = MEDIA_TASK_ENV;
		expect(isTranscriptionConfigured()).toBe(false);
	});

	it("accepts Amazon Transcribe or an AssemblyAI key", () => {
		env.current = { TRANSCRIPTION_BACKEND: "transcribe" };
		expect(isTranscriptionConfigured()).toBe(true);
		env.current = { ASSEMBLY_API_KEY: "key" };
		expect(isTranscriptionConfigured()).toBe(true);
	});
});

describe("startMediaTask", () => {
	it("runs the task privately, under the container name it was deployed with", async () => {
		env.current = MEDIA_TASK_ENV;
		send.mockResolvedValue({ tasks: [{ taskArn: "arn:task" }] });
		await expect(startMediaTask(TASK)).resolves.toBe("arn:task");
		expect(send.mock.calls[0]?.[0].input).toMatchObject({
			cluster: "arn:cluster",
			taskDefinition: "arn:taskdef",
			networkConfiguration: {
				awsvpcConfiguration: {
					subnets: ["subnet-1", "subnet-2"],
					securityGroups: ["sg-1"],
					assignPublicIp: "DISABLED",
				},
			},
			overrides: {
				containerOverrides: [
					{
						name: "whisper",
						environment: [
							{ name: "INPUT_BUCKET", value: "bucket" },
							{ name: "INPUT_KEY", value: "in.mp4" },
							{ name: "OUTPUT_KEY", value: "out.json" },
							{ name: "TASK_MODE", value: "keyframes" },
							{ name: "FRAMES_PREFIX", value: "frames/" },
						],
					},
				],
			},
		});
	});

	it("reports why a task did not start", async () => {
		env.current = MEDIA_TASK_ENV;
		send.mockResolvedValue({
			failures: [{ reason: "RESOURCE:CPU", detail: "no capacity" }],
		});
		await expect(startMediaTask(TASK)).rejects.toThrow(
			"Failed to start media task: RESOURCE:CPU no capacity",
		);
		send.mockResolvedValue({ tasks: [] });
		await expect(startMediaTask(TASK)).rejects.toThrow("no task ARN");
	});
});

describe("TRANSCRIPTION_BACKEND", () => {
	it("no longer accepts whisper", async () => {
		const { serverEnv } =
			await vi.importActual<typeof import("@cap/env")>("@cap/env");
		const problems = (backend: string) => {
			vi.stubEnv("TRANSCRIPTION_BACKEND", backend);
			const log = vi.spyOn(console, "error").mockImplementation(() => {});
			try {
				serverEnv();
				return "";
			} catch {
				return JSON.stringify(log.mock.calls);
			} finally {
				log.mockRestore();
				vi.unstubAllEnvs();
			}
		};
		expect(problems("whisper")).toContain("TRANSCRIPTION_BACKEND");
		expect(problems("transcribe")).not.toContain("TRANSCRIPTION_BACKEND");
	});
});
