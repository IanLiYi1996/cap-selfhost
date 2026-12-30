import { isUnchanged, readRecording } from "@/lib/speakers/recording";
import { storeVoice, voicesToSample } from "@/lib/speakers/voice-store";
import { computeVoices } from "@/lib/speakers/voice-task";
import { parseVttCues } from "@/lib/video-qa/transcript";

/** Keeps the voices of people in a recording who agreed to it. */
export async function voiceSamplesWorkflow({ videoId }: { videoId: string }) {
	"use workflow";

	return { stored: await sampleVoices(videoId) };
}

// One step from computing to storing: what a step returns is recorded, and a
// voice must not be.
async function sampleVoices(videoId: string): Promise<number> {
	"use step";

	try {
		const wanted = await voicesToSample(videoId);
		const heard = await readRecording(videoId);
		if (!heard?.settled || wanted.length === 0) return 0;
		const voices = await computeVoices(
			heard.video,
			heard.bucket,
			parseVttCues(heard.vtt),
			wanted.map(({ label }) => label),
		);
		// Otherwise this could be the voice of somebody who never agreed.
		if (!(await isUnchanged(videoId, heard.version))) return 0;
		let stored = 0;
		for (const { label, personId } of wanted) {
			const voice = voices[label];
			if (voice && (await storeVoice({ videoId, label, personId }, voice))) {
				stored++;
			}
		}
		console.log(
			`[speakers] ${videoId}: stored ${stored} of ${wanted.length} voices`,
		);
		return stored;
	} catch (error) {
		console.error(
			`[speakers] ${videoId}: storing voices failed`,
			error instanceof Error ? error.name : "",
		);
		return 0;
	}
}
