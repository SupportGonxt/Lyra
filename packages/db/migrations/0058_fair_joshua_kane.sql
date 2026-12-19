CREATE TABLE `signal_customer_holdings` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`customer_id` text NOT NULL,
	`product_id` text,
	`line` text,
	`premium_minor` integer,
	`currency` text,
	`policy_ref` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `signal_customer_holdings_uq` ON `signal_customer_holdings` (`tenant_id`,`customer_id`,`product_id`);--> statement-breakpoint
CREATE INDEX `signal_customer_holdings_customer_idx` ON `signal_customer_holdings` (`tenant_id`,`customer_id`);--> statement-breakpoint
CREATE TABLE `signal_holdout_assignments` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`customer_id` text NOT NULL,
	`campaign_id` text,
	`audience_id` text,
	`reason` text,
	`product_id` text,
	`channel_id` text,
	`arm` text NOT NULL,
	`disposition` text NOT NULL,
	`holdout_bps` integer NOT NULL,
	`salt_version` text NOT NULL,
	`ts` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `signal_holdout_assignments_ts_idx` ON `signal_holdout_assignments` (`tenant_id`,`ts`);--> statement-breakpoint
CREATE INDEX `signal_holdout_assignments_arm_idx` ON `signal_holdout_assignments` (`tenant_id`,`arm`,`disposition`);--> statement-breakpoint
CREATE INDEX `signal_holdout_assignments_seg_idx` ON `signal_holdout_assignments` (`tenant_id`,`reason`,`product_id`,`channel_id`,`arm`);