import { sql } from "drizzle-orm"
import {
  bigint,
  check,
  date,
  index,
  integer,
  jsonb,
  boolean,
  pgTable,
  primaryKey,
  text,
  uuid,
} from "drizzle-orm/pg-core"
import type { ParsedMedia } from "../media/formats"
import type { Task } from "../media/tasks"

// App timestamps use epoch milliseconds. Only the original UTC reservation day is charged.
const millis = (name: string) => bigint(name, { mode: "number" }).notNull()
const taskKey = () => ({ owner: uuid("owner").notNull(), taskId: uuid("task_id").notNull() })
export type Parse = { media: ParsedMedia; url: string }

export const parses = pgTable(
  "media_parses",
  {
    id: uuid("id").primaryKey(),
    owner: uuid("owner").notNull(),
    data: jsonb("data").$type<Parse>().notNull(),
    expiresAt: millis("expires_at"),
  },
  (t) => [index("media_parse_expiry").on(t.expiresAt)]
)

// A live pending task is the free reservation. Its single transition to ready
// increments daily usage in the same transaction, even across UTC midnight.
export const tasks = pgTable(
  "download_tasks",
  {
    ...taskKey(),
    data: jsonb("data").$type<Task>().notNull(),
    expiresAt: millis("expires_at"),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.taskId] }),
    index("media_owner_expiry").on(t.owner, t.expiresAt),
    index("media_task_expiry").on(t.expiresAt),
  ]
)

// Keep original and alias IDs after temporary task deletion. There is deliberately
// no cascading FK: a forgotten alias would make a replay a fresh billable request.
export const requests = pgTable(
  "download_requests",
  {
    ...taskKey(),
    requestId: uuid("request_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.owner, t.requestId] })]
)

export const usage = pgTable(
  "daily_download_usage",
  {
    owner: uuid("owner").notNull(),
    day: date("quota_day").notNull(),
    used: integer("used").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.day] }),
    check("media_usage_nonnegative", sql`${t.used} >= 0`),
  ]
)

export const budgets = pgTable(
  "provider_daily_budgets",
  {
    day: date("budget_day").primaryKey(),
    reserved: bigint("reserved", { mode: "number" }).notNull().default(0),
    spent: bigint("spent", { mode: "number" }).notNull().default(0),
  },
  (t) => [check("media_budget_nonnegative", sql`${t.reserved} >= 0 AND ${t.spent} >= 0`)]
)

// The durable dispatch intent becomes the receipt once Lumox responds. A null
// cost is unresolved, including after link expiry. Zero means confirmed no charge.
export const operations = pgTable(
  "provider_operations",
  {
    ...taskKey(),
    day: date("budget_day")
      .notNull()
      .references(() => budgets.day),
    reserved: integer("reserved").notNull(),
    // Keep timing on the permanent operation after the temporary URL is purged.
    // Legacy rows lack measurements and must not look like instant downloads.
    requestedAt: bigint("requested_at", { mode: "number" }),
    readyMs: bigint("ready_ms", { mode: "number" }),
    hd: boolean("hd"),
    videoId: text("video_id").notNull(),
    resourceType: text("resource_type").notNull(),
    formatId: text("format_id").notNull(),
    send: text("send_status", {
      enum: ["reserved", "sending", "accepted", "cancelled", "rejected"],
    })
      .notNull()
      .default("reserved"),
    status: text("settlement_status", {
      enum: ["reserved", "settlement_pending", "settled", "reconciliation_required", "released"],
    })
      .notNull()
      .default("reserved"),
    nextCheck: bigint("next_check_at", { mode: "number" }),
    recordId: text("record_id").unique(),
    headerCost: bigint("header_cost", { mode: "number" }),
    bodyCost: bigint("body_cost", { mode: "number" }),
    // Keep the scan position beyond the life of the downloadable file.
    historyPage: integer("history_page").default(1).notNull(),
    // A delivery veto and an unsaved fee survive independent task/budget writes.
    deliveryError: text("delivery_error", { enum: ["retry", "invalid_format"] }),
    deferredFee: bigint("deferred_fee", { mode: "number" }),
    historyCost: bigint("history_cost", { mode: "number" }),
    cost: bigint("actual_cost", { mode: "number" }),
    netCost: bigint("net_cost", { mode: "number" }),
    review: boolean("needs_review").default(false).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.taskId] }),
    check(
      "media_operation_amounts",
      sql`${t.reserved} > 0 AND ${t.cost} >= 0 AND ${t.netCost} >= 0`
    ),
    index("media_operation_day").on(t.day),
    index("media_unsettled")
      .on(t.nextCheck)
      .where(sql`${t.nextCheck} is not null`),
  ]
)

// Financial corrections are append-only. Evidence must identify the same
// record and a verified, ordered version of its final charge.
export const adjustments = pgTable(
  "provider_cost_adjustments",
  {
    ...taskKey(),
    evidenceId: text("evidence_id").notNull(),
    revision: integer("revision").notNull(),
    delta: bigint("delta", { mode: "number" }).notNull(),
    finalCost: bigint("final_cost", { mode: "number" }).notNull(),
    reason: text("reason").notNull(),
    createdAt: millis("created_at"),
  },
  (t) => [
    primaryKey({ columns: [t.owner, t.taskId, t.evidenceId] }),
    check("valid_final_cost", sql`${t.finalCost} >= 0 and ${t.revision} > 0`),
  ]
)

export const rateEvents = pgTable(
  "rate_limit_events",
  {
    scope: text("scope").notNull(),
    at: millis("at_ms"),
  },
  (t) => [index("media_rate_window").on(t.scope, t.at), index("media_rate_expiry").on(t.at)]
)

// A pause applies to the shared provider account. No secrets or URLs belong here.
export const pauses = pgTable("media_creation_pauses", {
  reason: integer("reason").primaryKey(),
  until: millis("until_ms"),
})

// Only aggregate valid upstream parse attempts. No new per-visitor history.
export const parseStats = pgTable("media_parse_stats", {
  day: date("day").primaryKey(),
  attempts: integer("attempts").notNull(),
  successes: integer("successes").notNull(),
})
