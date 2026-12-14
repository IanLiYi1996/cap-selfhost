-- 0066 and 0067 are older than a migration some installs ran before them
-- (this fork's 0066_mcp_token_scopes, now 0076), so drizzle, which only runs
-- migrations newer than the latest applied one, skipped them there. Creating
-- the tables only when missing fixes those installs and is a no-op elsewhere.
CREATE TABLE IF NOT EXISTS `meeting_notes_trial_uses` (
	`userId` varchar(15) NOT NULL,
	`meetingId` varchar(64) NOT NULL,
	`slot` int NOT NULL,
	`notesRuns` int NOT NULL DEFAULT 1,
	`askRuns` int NOT NULL DEFAULT 0,
	`startedAt` datetime NOT NULL,
	`completedAt` datetime,
	`createdAt` datetime NOT NULL,
	CONSTRAINT `meeting_notes_trial_uses_userId_meetingId_pk` PRIMARY KEY(`userId`,`meetingId`),
	CONSTRAINT `user_slot_idx` UNIQUE(`userId`,`slot`)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS `meeting_audio_usage` (
	`userId` varchar(15) NOT NULL,
	`day` date NOT NULL,
	`units` int NOT NULL DEFAULT 0,
	CONSTRAINT `meeting_audio_usage_userId_day_pk` PRIMARY KEY(`userId`,`day`)
);
