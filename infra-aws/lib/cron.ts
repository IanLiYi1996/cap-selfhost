import * as cdk from "aws-cdk-lib";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import type * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import { Construct } from "constructs";

export interface RecoveryCronProps {
	readonly appUrl: string;
	readonly cronSecret: secretsmanager.ISecret;
	readonly enabled: boolean;
}

/** The schedules match `apps/web/vercel.json`, which only runs on Vercel. */
export const RECOVERY_JOBS = [
	{
		id: "FinalizeStaleDesktopSegments",
		path: "/api/cron/finalize-stale-desktop-segments",
		schedule: events.Schedule.cron({ minute: "0/15" }),
	},
	{
		id: "RecoverFailedVideoProcessing",
		path: "/api/cron/recover-failed-video-processing",
		schedule: events.Schedule.cron({ minute: "7,22,37,52" }),
	},
] as const;

/**
 * Upstream recovers stuck and failed processing from Vercel cron jobs. Without
 * them a recording that exhausts its automatic attempts stays "Processing
 * failed" for good, so EventBridge calls the same routes through CloudFront.
 */
export class RecoveryCron extends Construct {
	constructor(scope: Construct, id: string, props: RecoveryCronProps) {
		super(scope, id);

		const connection = new events.Connection(this, "Connection", {
			description: "Bearer CRON_SECRET for cap-web's /api/cron routes",
			authorization: events.Authorization.apiKey(
				"Authorization",
				new cdk.SecretValue(
					`Bearer ${props.cronSecret.secretValue.unsafeUnwrap()}`,
				),
			),
		});

		for (const job of RECOVERY_JOBS) {
			const destination = new events.ApiDestination(this, job.id, {
				connection,
				endpoint: `${props.appUrl}${job.path}`,
				httpMethod: events.HttpMethod.GET,
				rateLimitPerSecond: 1,
			});
			new events.Rule(this, `${job.id}Schedule`, {
				schedule: job.schedule,
				enabled: props.enabled,
				targets: [
					// The routes answer 503 to report unhealthy processing, and the
					// next run comes within 15 minutes, so a failed call is not retried.
					new targets.ApiDestination(destination, {
						retryAttempts: 0,
						maxEventAge: cdk.Duration.minutes(5),
					}),
				],
			});
		}
	}
}
