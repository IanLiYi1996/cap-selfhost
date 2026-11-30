import type { Metadata } from "next";
import { TranscriptionVocabulary } from "./TranscriptionVocabulary";

export const metadata: Metadata = {
	title: "Transcription — Cap",
};

export default function TranscriptionPage() {
	return <TranscriptionVocabulary />;
}
