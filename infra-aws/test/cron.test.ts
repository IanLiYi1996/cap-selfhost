import * as cdk from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { CapStack } from "../lib/cap-stack.js";
import { CONFIG } from "../lib/config.js";

const synth = (context: Record<string, string> = {}) => {
	const app = new cdk.App({ context });
	const stack = new CapStack(app, "TestStack", {
		env: { account: "123456789012", region: CONFIG.region },
	});
	return Template.fromStack(stack);
};

const template = synth();

describe("RecoveryCron", () => {
	it("calls both recovery routes on upstream's Vercel schedule", () => {
		const rules = Object.values(template.findResources("AWS::Events::Rule"));
		expect(
			rules.map((rule) => rule.Properties.ScheduleExpression).sort(),
		).toEqual(["cron(0/15 * * * ? *)", "cron(7,22,37,52 * * * ? *)"]);
		const endpoints = JSON.stringify(
			Object.values(template.findResources("AWS::Events::ApiDestination")).map(
				(destination) => destination.Properties.InvocationEndpoint,
			),
		);
		expect(endpoints).toContain("/api/cron/finalize-stale-desktop-segments");
		expect(endpoints).toContain("/api/cron/recover-failed-video-processing");
		template.allResourcesProperties("AWS::Events::ApiDestination", {
			HttpMethod: "GET",
		});
	});

	it("does not retry a call that answers with an error", () => {
		template.allResourcesProperties("AWS::Events::Rule", {
			State: "ENABLED",
			Targets: [Match.objectLike({ RetryPolicy: { MaximumRetryAttempts: 0 } })],
		});
	});

	it("sends CRON_SECRET as a bearer token without putting it in the template", () => {
		const [connection] = Object.values(
			template.findResources("AWS::Events::Connection"),
		);
		const apiKey = connection?.Properties.AuthParameters.ApiKeyAuthParameters;
		expect(apiKey.ApiKeyName).toBe("Authorization");
		const [secretId] = Object.keys(
			template.findResources("AWS::SecretsManager::Secret"),
		).filter((id) => id.startsWith("SecretsCronSecret"));
		expect(secretId).toBeDefined();
		expect(apiKey.ApiKeyValue).toEqual({
			"Fn::Join": [
				"",
				[
					"Bearer {{resolve:secretsmanager:",
					{ Ref: secretId },
					":SecretString:::}}",
				],
			],
		});
	});

	it("stays disabled while the first deploy has no running tasks", () => {
		synth({ skipTasks: "true" }).allResourcesProperties("AWS::Events::Rule", {
			State: "DISABLED",
		});
	});
});
