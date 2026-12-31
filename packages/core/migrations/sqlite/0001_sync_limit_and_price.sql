CREATE TABLE `sync_limit` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`started_at` integer NOT NULL,
	`calls` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sync_limit_unique` ON `sync_limit` (`user_id`);--> statement-breakpoint
ALTER TABLE `purchase` ADD `price_amount` integer;--> statement-breakpoint
ALTER TABLE `purchase` ADD `price_currency` text;