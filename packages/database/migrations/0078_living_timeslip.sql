CREATE TABLE `organization_transcription_services` (
	`organizationId` varchar(15) NOT NULL,
	`kind` varchar(32) NOT NULL,
	`active` boolean NOT NULL DEFAULT false,
	`baseUrl` varchar(1024) NOT NULL,
	`model` varchar(255) NOT NULL,
	`encryptedApiKey` text,
	`maxUploadMb` int NOT NULL,
	`maxChunkMinutes` int,
	`sendVocabulary` boolean NOT NULL,
	`lastTest` json,
	`updatedByUserId` varchar(15) NOT NULL,
	`createdAt` timestamp NOT NULL DEFAULT (now()),
	`updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,
	CONSTRAINT `organization_transcription_services_organizationId_kind_pk` PRIMARY KEY(`organizationId`,`kind`)
);
