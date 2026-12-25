import { serverEnv } from "@cap/env";
import { Organisation, Video } from "@cap/web-domain";
import { Hono } from "hono";
import { z } from "zod";
import { AUDIO_UPLOAD_EXTENSIONS } from "@/lib/audio-upload-types";
import { startServerProcessing } from "@/lib/server-processing-start";
import { createServerProcessingUpload } from "@/lib/server-processing-upload";
import { withAuth } from "../../utils";

/**
 * A finished desktop meeting's audio, uploaded so it becomes a Cap in the
 * library (transcript, summary, Q&A, knowledge). The audio goes straight to
 * storage; processing puts it over a black picture.
 */
export const app = new Hono().use(withAuth);

const startSchema = z.object({
	format: z.enum(AUDIO_UPLOAD_EXTENSIONS),
	title: z.string().trim().max(255).optional(),
	durationSecs: z
		.number()
		.nonnegative()
		.max(24 * 3600)
		.optional(),
});

const completeSchema = z.object({
	videoId: z.string().min(1).max(64),
	rawFileKey: z.string().min(1).max(512),
	bucketId: z.string().max(64).nullable(),
});

app.post("/", async (c) => {
	const user = c.get("user");
	const body = startSchema.safeParse(await c.req.json().catch(() => null));
	if (!body.success) {
		return c.json(
			{ error: "invalid_request", detail: body.error.message },
			400,
		);
	}
	if (!user.activeOrganizationId) {
		return c.json({ error: "no_organization" }, 400);
	}

	let created: Awaited<ReturnType<typeof createServerProcessingUpload>>;
	try {
		created = await createServerProcessingUpload(user, {
			audio: body.data.format,
			title: body.data.title,
			duration:
				body.data.durationSecs === undefined
					? undefined
					: Math.round(body.data.durationSecs),
			orgId: Organisation.OrganisationId.make(user.activeOrganizationId),
		});
	} catch (error) {
		if (error instanceof Error && error.message === "upgrade_required") {
			return c.json({ error: "upgrade_required" }, 402);
		}
		throw error;
	}
	// The desktop app uploads with one PUT; other targets (Google Drive) are
	// not wired up there.
	if (created.uploadTarget.type !== "put") {
		return c.json({ error: "unsupported_storage" }, 501);
	}
	return c.json({
		videoId: created.id,
		rawFileKey: created.rawFileKey,
		bucketId: created.bucketId,
		upload: {
			url: created.uploadTarget.url,
			headers: created.uploadTarget.headers,
		},
		shareUrl: `${serverEnv().WEB_URL}/s/${created.id}`,
	});
});

app.post("/complete", async (c) => {
	const user = c.get("user");
	const body = completeSchema.safeParse(await c.req.json().catch(() => null));
	if (!body.success) {
		return c.json(
			{ error: "invalid_request", detail: body.error.message },
			400,
		);
	}
	try {
		await startServerProcessing(user, {
			videoId: Video.VideoId.make(body.data.videoId),
			rawFileKey: body.data.rawFileKey,
			bucketId: body.data.bucketId,
		});
	} catch (error) {
		const message = error instanceof Error ? error.message : "";
		if (message === "Video not found")
			return c.json({ error: "not_found" }, 404);
		if (message === "Unauthorized") return c.json({ error: "forbidden" }, 403);
		return c.json({ error: "invalid_request", detail: message }, 400);
	}
	return c.json({ ok: true });
});
