CREATE TABLE "media_parse_stats" (
	"day" date PRIMARY KEY NOT NULL,
	"attempts" integer NOT NULL,
	"successes" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "media_creation_pauses" (
	"reason" integer PRIMARY KEY NOT NULL,
	"until_ms" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "provider_operations" ADD COLUMN "requested_at" bigint;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD COLUMN "ready_ms" bigint;--> statement-breakpoint
ALTER TABLE "provider_operations" ADD COLUMN "hd" boolean;--> statement-breakpoint
CREATE INDEX "media_operation_day" ON "provider_operations" USING btree ("budget_day");