import { ECSClient, RunTaskCommand } from "@aws-sdk/client-ecs";
import { serverEnv } from "@cap/env";

export function isMediaTaskConfigured(): boolean {
	const env = serverEnv();
	return Boolean(
		env.MEDIA_TASK_CLUSTER_ARN &&
			env.MEDIA_TASK_DEFINITION_ARN &&
			env.MEDIA_TASK_SUBNET_IDS &&
			env.MEDIA_TASK_SECURITY_GROUP_ID,
	);
}

// Deployed task definitions carry this name; overrides are matched by it, and
// renaming it would break tasks started while a deployment is under way.
const CONTAINER_NAME = "whisper";

/** Starts the on-demand task that extracts keyframes, renders pages or reads voices. */
export async function startMediaTask(params: {
	bucket: string;
	inputKey: string;
	outputKey: string;
	mode: "keyframes" | "render-pages" | "speaker-embeddings";
	environment?: Record<string, string>;
}): Promise<string> {
	const env = serverEnv();
	const client = new ECSClient({ region: env.CAP_AWS_REGION });

	const response = await client.send(
		new RunTaskCommand({
			cluster: env.MEDIA_TASK_CLUSTER_ARN,
			taskDefinition: env.MEDIA_TASK_DEFINITION_ARN,
			launchType: "FARGATE",
			networkConfiguration: {
				awsvpcConfiguration: {
					subnets: (env.MEDIA_TASK_SUBNET_IDS ?? "")
						.split(",")
						.map((s) => s.trim())
						.filter(Boolean),
					securityGroups: [env.MEDIA_TASK_SECURITY_GROUP_ID ?? ""],
					assignPublicIp: "DISABLED",
				},
			},
			overrides: {
				containerOverrides: [
					{
						name: CONTAINER_NAME,
						environment: [
							{ name: "INPUT_BUCKET", value: params.bucket },
							{ name: "INPUT_KEY", value: params.inputKey },
							{ name: "OUTPUT_KEY", value: params.outputKey },
							{ name: "TASK_MODE", value: params.mode },
							...Object.entries(params.environment ?? {}).map(
								([name, value]) => ({ name, value }),
							),
						],
					},
				],
			},
		}),
	);

	const failure = response.failures?.[0];
	if (failure) {
		throw new Error(
			`Failed to start media task: ${failure.reason ?? "unknown"} ${failure.detail ?? ""}`.trim(),
		);
	}

	const taskArn = response.tasks?.[0]?.taskArn;
	if (!taskArn) throw new Error("RunTask returned no task ARN");
	return taskArn;
}
