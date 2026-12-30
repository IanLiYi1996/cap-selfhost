import { start } from "workflow/api";
import { createRateLimiter } from "@/lib/ai/memory-rate-limit";
import { parseSpeakerName } from "@/lib/speakers/labels";
import { quietly, reply, signIn, writer } from "@/lib/speakers/people-api";
import { voiceFiles } from "@/lib/speakers/voice-files";
import { addVoiceUpload, finishVoiceUpload } from "@/lib/speakers/voice-store";
import { uploadKey, voicesConfigured } from "@/lib/speakers/voice-task";
import { voiceUploadWorkflow } from "@/workflows/voice-upload";

export const dynamic = "force-dynamic";

const MAX_BYTES = 25 * 1024 * 1024;
// The name and the form around the file.
const MAX_REQUEST_BYTES = MAX_BYTES + 64 * 1024;

const isLimited = createRateLimiter(60 * 60 * 1000, 60);

// A browser that does not know the type sends this one.
const UNKNOWN_TYPE = "application/octet-stream";

const isRecording = ({ type, name }: File) =>
	type && type !== UNKNOWN_TYPE
		? /^(audio|video)\//.test(type)
		: /\.(m4a|mp3|wav|ogg|opus|aac|flac|webm|mp4)$/i.test(name);

/** Adds a voice from a recording made or chosen on the People page. */
export async function POST(request: Request) {
	const user = await writer(request);
	if (!user) return signIn();
	if (!voicesConfigured()) {
		return reply({ error: "Voices cannot be remembered here." }, 422);
	}
	if (isLimited(user.id)) {
		return reply({ error: "Too many voices. Try again in an hour." }, 429);
	}
	// Checked first: reading the form takes all of it into memory.
	const length = Number(request.headers.get("content-length") ?? Number.NaN);
	if (!Number.isFinite(length)) {
		return reply({ error: "The size of the file is missing." }, 411);
	}
	if (length > MAX_REQUEST_BYTES) return tooLarge();
	const form = await request.formData().catch(() => null);
	const name = parseSpeakerName(form?.get("name"));
	const audio = form?.get("audio");
	if (!name) return reply({ error: "Enter a valid name." }, 422);
	if (form?.get("agreed") !== "true") {
		return reply({ error: "Ask them first." }, 422);
	}
	if (!(audio instanceof File) || audio.size === 0 || !isRecording(audio)) {
		return reply({ error: "Choose or record some audio." }, 422);
	}
	if (audio.size > MAX_BYTES) return tooLarge();
	return quietly("adding a voice", () => add(user.id, name, audio));
}

const tooLarge = () => reply({ error: "Choose a file under 25 MB." }, 413);

async function add(userId: string, name: string, audio: File) {
	const added = await addVoiceUpload(userId, name);
	if (!added) {
		return reply(
			{ error: "This person has five added voices. Remove one first." },
			409,
		);
	}
	try {
		await voiceFiles().write(
			uploadKey(added.id),
			new Uint8Array(await audio.arrayBuffer()),
			audio.type || UNKNOWN_TYPE,
		);
		await start(voiceUploadWorkflow, [{ uploadId: added.id }]);
	} catch (error) {
		console.error(
			`[speakers] upload ${added.id}: could not start`,
			error instanceof Error ? error.name : "",
		);
		await finishVoiceUpload(added.id, { reason: "error" });
		await voiceFiles()
			.remove(uploadKey(added.id))
			.catch(() => {});
		return reply({ error: "The voice could not be read. Try again." }, 500);
	}
	return reply(added);
}
