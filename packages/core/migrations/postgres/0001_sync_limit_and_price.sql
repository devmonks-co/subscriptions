CREATE TABLE "sync_limit" (
	"id" text PRIMARY KEY NOT NULL,
	"user_id" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"calls" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "purchase" ADD COLUMN "price_amount" integer;--> statement-breakpoint
ALTER TABLE "purchase" ADD COLUMN "price_currency" text;--> statement-breakpoint
CREATE UNIQUE INDEX "sync_limit_unique" ON "sync_limit" USING btree ("user_id");