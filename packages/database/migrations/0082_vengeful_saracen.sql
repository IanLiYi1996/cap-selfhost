CREATE TABLE `voice_searches` (
	`ownerId` varchar(15) NOT NULL,
	`runId` varchar(15) NOT NULL,
	`remaining` int NOT NULL,
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `voice_searches_ownerId` PRIMARY KEY(`ownerId`)
);
--> statement-breakpoint
ALTER TABLE `video_speaker_suggestions` ADD `runId` varchar(15);