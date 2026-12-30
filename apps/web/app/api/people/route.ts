import { getCurrentUser } from "@cap/database/auth/session";
import { reply, signIn } from "@/lib/speakers/people-api";
import { listPeople } from "@/lib/speakers/store";
import { voicesConfigured } from "@/lib/speakers/voice-task";

export const dynamic = "force-dynamic";

export async function GET() {
	const user = await getCurrentUser();
	return user
		? reply({
				people: await listPeople(user.id),
				voicesAvailable: voicesConfigured(),
			})
		: signIn();
}
