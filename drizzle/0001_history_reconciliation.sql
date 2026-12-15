ALTER TABLE "provider_operations" ADD COLUMN "history_page" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD COLUMN "history_cost" bigint;