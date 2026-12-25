-- Fork change to upstream's migration. Installs of this fork already have a
-- nullable `scope` varchar(64) on both tables, from the fork's own MCP scope
-- migration (0066/0076_mcp_token_scopes, since removed), and a plain ADD would
-- fail there and stop the app from starting. Each table gets the column added
-- as upstream does when it is missing, and otherwise reset to caps:read and
-- changed to upstream's definition: the fork stored caps:write for uploads,
-- which upstream reads as permission to edit recordings.
SET @cap_has_scope = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mcp_oauth_codes' AND column_name = 'scope');--> statement-breakpoint
SET @cap_sql = IF(@cap_has_scope > 0, 'UPDATE `mcp_oauth_codes` SET `scope` = ''caps:read''', 'ALTER TABLE `mcp_oauth_codes` ADD `scope` varchar(255) DEFAULT ''caps:read'' NOT NULL');--> statement-breakpoint
PREPARE cap_stmt FROM @cap_sql;--> statement-breakpoint
EXECUTE cap_stmt;--> statement-breakpoint
DEALLOCATE PREPARE cap_stmt;--> statement-breakpoint
SET @cap_sql = IF(@cap_has_scope > 0, 'ALTER TABLE `mcp_oauth_codes` MODIFY `scope` varchar(255) DEFAULT ''caps:read'' NOT NULL', 'DO 0');--> statement-breakpoint
PREPARE cap_stmt FROM @cap_sql;--> statement-breakpoint
EXECUTE cap_stmt;--> statement-breakpoint
DEALLOCATE PREPARE cap_stmt;--> statement-breakpoint
SET @cap_has_scope = (SELECT COUNT(*) FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'mcp_oauth_tokens' AND column_name = 'scope');--> statement-breakpoint
SET @cap_sql = IF(@cap_has_scope > 0, 'UPDATE `mcp_oauth_tokens` SET `scope` = ''caps:read''', 'ALTER TABLE `mcp_oauth_tokens` ADD `scope` varchar(255) DEFAULT ''caps:read'' NOT NULL');--> statement-breakpoint
PREPARE cap_stmt FROM @cap_sql;--> statement-breakpoint
EXECUTE cap_stmt;--> statement-breakpoint
DEALLOCATE PREPARE cap_stmt;--> statement-breakpoint
SET @cap_sql = IF(@cap_has_scope > 0, 'ALTER TABLE `mcp_oauth_tokens` MODIFY `scope` varchar(255) DEFAULT ''caps:read'' NOT NULL', 'DO 0');--> statement-breakpoint
PREPARE cap_stmt FROM @cap_sql;--> statement-breakpoint
EXECUTE cap_stmt;--> statement-breakpoint
DEALLOCATE PREPARE cap_stmt;
