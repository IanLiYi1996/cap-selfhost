ALTER TABLE `known_people` ADD `voiceConsentAt` timestamp;--> statement-breakpoint
ALTER TABLE `video_speaker_names` ADD `voiceprint` text;--> statement-breakpoint
ALTER TABLE `video_speaker_names` ADD `voiceModel` varchar(64);