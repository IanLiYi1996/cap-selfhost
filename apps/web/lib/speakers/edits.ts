import type { VideoEditSpec } from "@cap/database/types";
import {
	type EditTranscript,
	remapEditTranscriptThroughSpec,
} from "@/lib/edit-transcript";
import { labelSpans, matchLabels, spansFromWords } from "@/lib/speakers/labels";
import { parseVttCues } from "@/lib/video-qa/transcript";

/**
 * An edit rewrites the captions from the word transcript, which can come from
 * another transcription pass whose letters mean other people. Both are
 * compared on the timeline the current captions use.
 */
export function labelsAfterEdit(
	captions: string | null,
	transcript: EditTranscript,
	previousSpec: VideoEditSpec,
): Record<string, string> {
	if (!captions) return {};
	return matchLabels(
		labelSpans(parseVttCues(captions)),
		spansFromWords(
			remapEditTranscriptThroughSpec(transcript, previousSpec).words,
		),
	);
}
