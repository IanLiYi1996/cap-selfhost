import { organizationSession } from "@/lib/organization-session";
import {
	parseKeyChange,
	parseServiceConfig,
} from "@/lib/transcription/service-config";
import { recordTest, resolveKey } from "@/lib/transcription/service-store";
import { testService } from "@/lib/transcription/service-test";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST(request: Request) {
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
	const parsed = parseServiceConfig(body?.config);
	if (!parsed.ok) return refuse(parsed.error);
	const change = parseKeyChange(body?.key);
	if (!change) return refuse("Send the whole form.");
	const key = await resolveKey(session.orgId, parsed.config, change);
	if (!key.ok) return refuse(key.error);

	const result = await testService(parsed.config, key.key);
	await recordTest(
		session.orgId,
		session.user.id,
		parsed.config,
		key.key,
		result,
	);
	return Response.json(result);
}
