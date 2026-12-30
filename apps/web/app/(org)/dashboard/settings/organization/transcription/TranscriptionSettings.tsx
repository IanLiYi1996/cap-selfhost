"use client";

import { useState } from "react";
import { TranscriptionService } from "./TranscriptionService";
import { TranscriptionVocabulary } from "./TranscriptionVocabulary";

export function TranscriptionSettings() {
	const [customService, setCustomService] = useState(false);
	return (
		<div className="flex flex-col gap-10">
			<TranscriptionService onActive={setCustomService} />
			<TranscriptionVocabulary customService={customService} />
		</div>
	);
}
