CREATE TABLE "provider_cost_adjustments" (
	"owner" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"evidence_id" text NOT NULL,
	"revision" integer NOT NULL,
	"delta" bigint NOT NULL,
	"final_cost" bigint NOT NULL,
	"reason" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "provider_cost_adjustments_owner_task_id_evidence_id_pk" PRIMARY KEY("owner","task_id","evidence_id"),
	CONSTRAINT "valid_final_cost" CHECK ("provider_cost_adjustments"."final_cost" >= 0 and "provider_cost_adjustments"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "provider_daily_budgets" (
	"budget_day" date PRIMARY KEY NOT NULL,
	"reserved" bigint DEFAULT 0 NOT NULL,
	"spent" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "media_budget_nonnegative" CHECK ("provider_daily_budgets"."reserved" >= 0 AND "provider_daily_budgets"."spent" >= 0)
);
--> statement-breakpoint
CREATE TABLE "provider_operations" (
	"owner" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"budget_day" date NOT NULL,
	"reserved" integer NOT NULL,
	"video_id" text NOT NULL,
	"resource_type" text NOT NULL,
	"format_id" text NOT NULL,
	"send_status" text DEFAULT 'reserved' NOT NULL,
	"settlement_status" text DEFAULT 'reserved' NOT NULL,
	"next_check_at" bigint,
	"record_id" text,
	"header_cost" bigint,
	"body_cost" bigint,
	"actual_cost" bigint,
	"net_cost" bigint,
	"needs_review" boolean DEFAULT false NOT NULL,
	CONSTRAINT "provider_operations_owner_task_id_pk" PRIMARY KEY("owner","task_id"),
	CONSTRAINT "provider_operations_record_id_unique" UNIQUE("record_id"),
	CONSTRAINT "media_operation_amounts" CHECK ("provider_operations"."reserved" > 0 AND "provider_operations"."actual_cost" >= 0 AND "provider_operations"."net_cost" >= 0)
);
--> statement-breakpoint
CREATE TABLE "media_parses" (
	"id" uuid PRIMARY KEY NOT NULL,
	"owner" uuid NOT NULL,
	"data" jsonb NOT NULL,
	"expires_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "rate_limit_events" (
	"scope" text NOT NULL,
	"at_ms" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE "download_requests" (
	"owner" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"request_id" uuid NOT NULL,
	CONSTRAINT "download_requests_owner_request_id_pk" PRIMARY KEY("owner","request_id")
);
--> statement-breakpoint
CREATE TABLE "download_tasks" (
	"owner" uuid NOT NULL,
	"task_id" uuid NOT NULL,
	"data" jsonb NOT NULL,
	"expires_at" bigint NOT NULL,
	CONSTRAINT "download_tasks_owner_task_id_pk" PRIMARY KEY("owner","task_id")
);
--> statement-breakpoint
CREATE TABLE "daily_download_usage" (
	"owner" uuid NOT NULL,
	"quota_day" date NOT NULL,
	"used" integer NOT NULL,
	CONSTRAINT "daily_download_usage_owner_quota_day_pk" PRIMARY KEY("owner","quota_day"),
	CONSTRAINT "media_usage_nonnegative" CHECK ("daily_download_usage"."used" >= 0)
);
--> statement-breakpoint
ALTER TABLE "provider_operations" ADD CONSTRAINT "provider_operations_budget_day_provider_daily_budgets_budget_day_fk" FOREIGN KEY ("budget_day") REFERENCES "public"."provider_daily_budgets"("budget_day") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "media_unsettled" ON "provider_operations" USING btree ("next_check_at") WHERE "provider_operations"."next_check_at" is not null;--> statement-breakpoint
CREATE INDEX "media_parse_expiry" ON "media_parses" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "media_rate_window" ON "rate_limit_events" USING btree ("scope","at_ms");--> statement-breakpoint
CREATE INDEX "media_rate_expiry" ON "rate_limit_events" USING btree ("at_ms");--> statement-breakpoint
CREATE INDEX "media_owner_expiry" ON "download_tasks" USING btree ("owner","expires_at");--> statement-breakpoint
CREATE INDEX "media_task_expiry" ON "download_tasks" USING btree ("expires_at");