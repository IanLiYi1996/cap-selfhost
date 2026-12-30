import { createRateLimiter } from "@/lib/ai/memory-rate-limit";
import { quietly, reply, signIn, writer } from "@/lib/speakers/people-api";
import { queueIdentifyPeople } from "@/lib/speakers/queue";

export const dynamic = "force-dynamic";

const isLimited = createRateLimiter(60 * 60 * 1000, 20);

export async function POST(request: Request) {
	const user = await writer(request);
	if (!user) return signIn();
	if (isLimited(user.id)) {
		return reply({ error: "Too many searches. Try again in an hour." }, 429);
	}
	return quietly("listening to recordings", async () =>
		reply({ started: await queueIdentifyPeople(user.id) }),
	);
}
