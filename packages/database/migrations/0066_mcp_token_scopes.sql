ALTER TABLE `mcp_oauth_codes` ADD `scope` varchar(64);--> statement-breakpoint
ALTER TABLE `mcp_oauth_tokens` ADD `scope` varchar(64);