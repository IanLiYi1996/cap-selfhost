import type { Metadata } from "next";
import { TranscriptionSettings } from "./TranscriptionSettings";

export const metadata: Metadata = {
	title: "Transcription — Cap",
};

export default function TranscriptionPage() {
	return <TranscriptionSettings />;
}
