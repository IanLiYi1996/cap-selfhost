import type { HeardVoice } from "@/lib/speakers/evidence";
import { labelSpans } from "@/lib/speakers/labels";
import { isUnchanged, readRecording } from "@/lib/speakers/recording";
import { hasVoices, loadVoices } from "@/lib/speakers/voice-store";
import { computeVoices, voicesAvailable } from "@/lib/speakers/voice-task";
import { matchVoices } from "@/lib/speakers/voices";
import { parseVttCues } from "@/lib/video-qa/transcript";

/**
 * Which labels of a recording sound like somebody its owner remembers. Never
 * returns a voice, so a workflow step may return what this does. Null when the
 * recording changed meanwhile, and the labels with it.
 */
export async function hearKnownPeople(
	videoId: string,
	ownerId: string,
	wants: (label: string) => boolean = () => true,
): Promise<HeardVoice[] | null> {
	if (!(await hasVoices(ownerId))) return [];
	const recording = await readRecording(videoId);
	if (!recording || !voicesAvailable(recording.video)) return [];
	if (!recording.settled) return null;
	const cues = parseVttCues(recording.vtt);
	const spans = labelSpans(cues);
	const labels = [...new Set(spans.map(({ label }) => label))].filter(wants);
	if (labels.length === 0) return [];
	const voices = await computeVoices(
		recording.video,
		recording.bucket,
		cues,
		labels,
	);
	if (!(await isUnchanged(videoId, recording.version))) return null;
	return matchVoices(voices, await loadVoices(ownerId)).map((match) => ({
		...match,
		at: spans
			.filter(({ label }) => label === match.label)
			.reduce((best, span) =>
				span.end - span.start > best.end - best.start ? span : best,
			).start,
	}));
}
