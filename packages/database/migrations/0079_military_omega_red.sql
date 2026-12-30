CREATE TABLE `known_people` (
	`id` varchar(15) NOT NULL,
	`ownerId` varchar(15) NOT NULL,
	`name` varchar(80) NOT NULL,
	`aliases` json NOT NULL,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `known_people_id` PRIMARY KEY(`id`)
);
--> statement-breakpoint
CREATE TABLE `video_speaker_names` (
	`videoId` varchar(15) NOT NULL,
	`label` varchar(16) NOT NULL,
	`personId` varchar(15) NOT NULL,
	CONSTRAINT `video_speaker_names_videoId_label_pk` PRIMARY KEY(`videoId`,`label`)
);
--> statement-breakpoint
CREATE TABLE `video_speaker_suggestions` (
	`videoId` varchar(15) NOT NULL,
	`status` varchar(16) NOT NULL,
	`suggestions` json NOT NULL,
	`participants` json NOT NULL,
	`startedAt` timestamp NOT NULL,
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `video_speaker_suggestions_videoId` PRIMARY KEY(`videoId`)
);
--> statement-breakpoint
ALTER TABLE `video_speaker_names` ADD CONSTRAINT `video_speaker_names_videoId_videos_id_fk` FOREIGN KEY (`videoId`) REFERENCES `videos`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE `video_speaker_suggestions` ADD CONSTRAINT `video_speaker_suggestions_videoId_videos_id_fk` FOREIGN KEY (`videoId`) REFERENCES `videos`(`id`) ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX `known_people_owner_idx` ON `known_people` (`ownerId`);--> statement-breakpoint
CREATE INDEX `video_speaker_names_person_idx` ON `video_speaker_names` (`personId`);