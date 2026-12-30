import { serverEnv } from "@cap/env";
import { isAwsTranscribeConfigured } from "@/lib/aws-transcribe";
import { organizationSession } from "@/lib/organization-session";
import {
	parseKeyChange,
	parseServiceConfig,
} from "@/lib/transcription/service-config";
import {
	saveService,
	serviceViews,
	useDeploymentDefault as turnOffServices,
} from "@/lib/transcription/service-store";

export const dynamic = "force-dynamic";

function deploymentDefault() {
	if (isAwsTranscribeConfigured()) return "Amazon Transcribe";
	return serverEnv().ASSEMBLY_API_KEY ? "AssemblyAI" : null;
}

const state = async (orgId: string, canEdit: boolean) =>
	Response.json({
		canEdit,
		deploymentDefault: deploymentDefault(),
		services: await serviceViews(orgId),
	});

export async function GET() {
	const session = await organizationSession();
	if (!session.ok) return session.response;
	return state(session.orgId, session.canEdit);
}

export async function PUT(request: Request) {
	const session = await organizationSession(request);
	if (!session.ok) return session.response;
	if (!session.canEdit) {
		return Response.json(
			{ error: "Only organization owners and admins can do this." },
			{ status: 403 },
		);
	}
	const body = (await request.json().catch(() => null)) as Record<
		string,
		unknown
	> | null;
	const refuse = (error: string) => Response.json({ error }, { status: 422 });
	if (body?.use === "default") {
		await turnOffServices(session.orgId, session.user.id);
		return state(session.orgId, true);
	}
	const parsed = parseServiceConfig(body?.config);
	if (!parsed.ok) return refuse(parsed.error);
	const key = parseKeyChange(body?.key);
	if (body?.use !== "custom" || !key || typeof body.active !== "boolean") {
		return refuse("Send the whole form.");
	}
	const saved = await saveService(
		session.orgId,
		session.user.id,
		parsed.config,
		key,
		body.active,
	);
	return saved.ok ? state(session.orgId, true) : refuse(saved.error);
}
