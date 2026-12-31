CREATE TABLE "billing_customer" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"account" text NOT NULL,
	"environment" text NOT NULL,
	"external_customer_id" text NOT NULL,
	"user_id" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product" (
	"id" text PRIMARY KEY NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"interval" text,
	"trial_days" integer,
	"active" boolean NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_entitlement" (
	"id" text PRIMARY KEY NOT NULL,
	"product_id" text NOT NULL,
	"entitlement" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "provider_event" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"external_event_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" text NOT NULL,
	"attempts" integer NOT NULL,
	"next_attempt_at" timestamp with time zone NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"processed_at" timestamp with time zone,
	"last_error" text
);
--> statement-breakpoint
CREATE TABLE "provider_product" (
	"id" text PRIMARY KEY NOT NULL,
	"provider" text NOT NULL,
	"account" text NOT NULL,
	"external_product_id" text NOT NULL,
	"product_id" text NOT NULL,
	"price_cents" integer,
	"currency" text
);
--> statement-breakpoint
CREATE TABLE "purchase" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"customer_id" text,
	"provider" text NOT NULL,
	"account" text NOT NULL,
	"environment" text NOT NULL,
	"external_id" text NOT NULL,
	"channel" text NOT NULL,
	"external_product_id" text NOT NULL,
	"kind" text NOT NULL,
	"period_start" timestamp with time zone,
	"period_end" timestamp with time zone,
	"trial_ends_at" timestamp with time zone,
	"access_ends_at" timestamp with time zone,
	"will_renew" boolean NOT NULL,
	"billing_issue" boolean DEFAULT false NOT NULL,
	"scheduled_external_product_id" text,
	"scheduled_at" timestamp with time zone,
	"ended_at" timestamp with time zone,
	"end_reason" text,
	"provider_data" jsonb NOT NULL,
	"missing_since" timestamp with time zone,
	"access_change_notified_at" timestamp with time zone,
	"checked_at" timestamp with time zone,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "purchase_event" (
	"id" text PRIMARY KEY NOT NULL,
	"purchase_id" text NOT NULL,
	"user_id" text NOT NULL,
	"type" text NOT NULL,
	"state" jsonb NOT NULL,
	"actor_id" text,
	"reason" text,
	"provider_event_id" text,
	"occurred_at" timestamp with time zone NOT NULL,
	"seq" integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "billing_customer_unique" ON "billing_customer" USING btree ("provider","account","external_customer_id","environment");--> statement-breakpoint
CREATE INDEX "billing_customer_user_idx" ON "billing_customer" USING btree ("user_id");--> statement-breakpoint
CREATE UNIQUE INDEX "product_key_unique" ON "product" USING btree ("key");--> statement-breakpoint
CREATE UNIQUE INDEX "product_entitlement_unique" ON "product_entitlement" USING btree ("product_id","entitlement");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_event_unique" ON "provider_event" USING btree ("provider","external_event_id");--> statement-breakpoint
CREATE INDEX "provider_event_pending_idx" ON "provider_event" USING btree ("next_attempt_at") WHERE status = 'pending';--> statement-breakpoint
CREATE INDEX "provider_event_received_idx" ON "provider_event" USING btree ("received_at");--> statement-breakpoint
CREATE UNIQUE INDEX "provider_product_unique" ON "provider_product" USING btree ("provider","account","external_product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_unique" ON "purchase" USING btree ("provider","account","environment","external_id");--> statement-breakpoint
CREATE INDEX "purchase_user_access_idx" ON "purchase" USING btree ("user_id","access_ends_at");--> statement-breakpoint
CREATE INDEX "purchase_live_end_idx" ON "purchase" USING btree ("access_ends_at") WHERE ended_at is null;--> statement-breakpoint
CREATE INDEX "purchase_missing_idx" ON "purchase" USING btree ("missing_since") WHERE missing_since is not null;--> statement-breakpoint
CREATE INDEX "purchase_customer_idx" ON "purchase" USING btree ("customer_id");--> statement-breakpoint
CREATE INDEX "purchase_created_idx" ON "purchase" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "purchase_unreported_end_idx" ON "purchase" USING btree ("access_ends_at") WHERE access_change_notified_at is null or access_ends_at > access_change_notified_at;--> statement-breakpoint
CREATE UNIQUE INDEX "purchase_open_grant_unique" ON "purchase" USING btree ("user_id","external_product_id") WHERE provider = 'admin' and ended_at is null;--> statement-breakpoint
CREATE INDEX "purchase_event_purchase_idx" ON "purchase_event" USING btree ("purchase_id");--> statement-breakpoint
CREATE INDEX "purchase_event_user_idx" ON "purchase_event" USING btree ("user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "purchase_event_occurred_idx" ON "purchase_event" USING btree ("occurred_at");