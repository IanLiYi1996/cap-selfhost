interface KnowledgeIndexPayload {
	videoId: string;
}

/** Re-index one meeting for cross-meeting search; see lib/knowledge. */
export async function knowledgeIndexWorkflow(payload: KnowledgeIndexPayload) {
	"use workflow";

	const outcome = await indexMeeting(payload.videoId);
	return { success: outcome.status === "indexed", message: outcome.status };
}

async function indexMeeting(videoId: string) {
	"use step";

	// Transcription and AI generation queue this workflow, and they run on the
	// light workflow runtime; the indexer needs the full web runtime, so it is
	// loaded only here, in this workflow's own step.
	const { indexVideoKnowledge } = await import("@/lib/knowledge/indexer");
	const outcome = await indexVideoKnowledge(videoId);
	if (outcome.status === "indexed") {
		console.log(
			`[knowledge] ${videoId}: ${outcome.chunks} chunks, ${outcome.embedded} embedded, ${outcome.removed} removed, ${outcome.failed} failed`,
		);
	}
	return outcome;
}
