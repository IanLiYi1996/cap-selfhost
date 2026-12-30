CREATE TABLE `person_voice_uploads` (
	`id` varchar(15) NOT NULL,
	`personId` varchar(15) NOT NULL,
	`status` varchar(16) NOT NULL,
	`reason` varchar(16),
	`voiceprint` text,
	`voiceModel` varchar(64),
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	CONSTRAINT `person_voice_uploads_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
ALTER TABLE `video_speaker_suggestions` ADD `dismissed` json;--> statement-breakpoint
ALTER TABLE `person_voice_uploads` ADD CONSTRAINT `person_voice_uploads_personId_known_people_id_fk` FOREIGN KEY (`personId`) REFERENCES `known_people`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `person_voice_uploads_person_idx` ON `person_voice_uploads` (`personId`);