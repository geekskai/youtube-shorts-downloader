import { and, eq, gt, sql } from "drizzle-orm"
import { budgets, operations, parseStats, pauses, usage } from "../db/schema"
import { dbMillis, lock, storage } from "./store"

import { isAccountError } from "./errors"
import { DAILY_LIMIT, LINK_TTL_MS } from "./task"
const cooldownMs = 5 * 60_000

// No signed URL, API response, identity or file metadata leaves the service.
// The structured log remains available if the optional receiver is offline.
async function alertOperations(event: string, values: Record<string, string | number>) {
  console.error("[media] alert", { event, ...values })
  const target = process.env.MEDIA_ALERT_WEBHOOK_URL
  if (!target) return
  try {
    const url = new URL(target)
    if (url.protocol !== "https:" || url.username || url.password)
      throw new Error("Invalid alert destination")
    const response = await fetch(url.href, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1500),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ event, ...values }),
    })
    if (!response.ok) throw new Error("Receiver unavailable")
  } catch (error: unknown) {
    console.warn("[media] alert delivery failed", error instanceof Error ? error.name : "unknown")
  }
}

// Persist a shared deadline before the caller processes a refusal. Never
// replace evidence on a paid response with a monitoring error.
export async function observeProvider(
  code: number | undefined,
  balance: string | null,
  retryMs: number
) {
  const remaining = balance?.trim()
  const empty = !!remaining && /^0+$/.test(remaining)
  const reason = code && isAccountError(code) ? code : empty ? 40020 : undefined
  if (!reason) return
  const delay = Math.max(
    cooldownMs,
    Number.isSafeInteger(retryMs) ? Math.min(retryMs, 86400000) : 0
  )
  try {
    const opened = await storage("pause creation", (db) =>
      db.transaction(async (tx) => {
        await lock(tx, "provider:pause")
        const [previous] = await tx
          .select()
          .from(pauses)
          .where(and(eq(pauses.reason, reason), gt(pauses.until, dbMillis)))
        const until = sql`${dbMillis} + ${delay}::bigint`
        await tx
          .insert(pauses)
          .values({ reason, until })
          .onConflictDoUpdate({
            target: pauses.reason,
            set: { until: sql`greatest(${pauses.until},${until})` },
          })
        return !previous
      })
    )
    if (opened) await alertOperations("creation_paused", { reason, delay })
  } catch (error: unknown) {
    console.error(
      "[media] could not persist pause",
      error instanceof Error ? error.name : "unknown"
    )
    await alertOperations("pause_write_failed", { reason })
  }
}

const utcDay = sql`(to_timestamp(${dbMillis}/1000.0) at time zone 'UTC')::date`

// Count the normalized provider calls only, never pasted URLs or idle visits.
export async function recordParse(success: boolean) {
  try {
    await storage("parse counters", (db) =>
      db
        .insert(parseStats)
        .values({
          day: utcDay,
          attempts: 1,
          successes: Number(success),
        })
        .onConflictDoUpdate({
          target: parseStats.day,
          set: {
            attempts: sql`${parseStats.attempts}+1`,
            successes: sql`${parseStats.successes}+${Number(success)}`,
          },
        })
    )
  } catch (error: unknown) {
    console.warn(
      "[media] parse counter unavailable",
      error instanceof Error ? error.name : "unknown"
    )
  }
}

// Report the original UTC budget day. Reservation and net cost stay separate.
// Querying the same day after a late correction reads the updated ledger.
// Repeated positive charges within one file lifetime are review signals,
// never automatic refunds. Usage expires after two days, so older reports
// omit quota comparisons rather than flagging every purged row as missing.
export async function dailySummary(day?: string) {
  if (day !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error("Invalid UTC day")
  return storage("daily summary", async (db) => {
    const result = await db.execute(sql`
      with selected as (select ${day === undefined ? sql`${utcDay}-1` : sql`${day}::date`} as d),
      measured as (
        select * from ${operations} join selected on budget_day=d
      ),
      owner_counts as (
        select owner, count(ready_ms) as debits from measured group by owner
      ),
      quota_check as (
        select count(*) filter(where coalesce(used,0) <> coalesce(debits,0)
          or used > ${DAILY_LIMIT})::int as anomalies, count(*)::int as owners
        from owner_counts full join
          (select owner,used from ${usage} join selected on quota_day=d) as daily using(owner)
      ),
      charges as (
        select budget_day, requested_at - lag(requested_at) over (
          partition by owner,video_id,resource_type,format_id order by requested_at
        ) as gap
        from ${operations} join selected on budget_day between d-1 and d
        where net_cost > 0 and requested_at is not null
      ),
      repeats as (
        select count(*) filter(where gap < ${LINK_TTL_MS})::int as suspected_repeats,
          count(*)::int as paid from charges join selected on budget_day=d
      ),
      totals as (
        select count(*)::int as intents,
          count(*) filter(where send_status='accepted')::int as accepted,
          count(ready_ms)::int as ready,
          count(*) filter(where ready_ms is not null and resource_type='audio')::int as audio,
          count(*) filter(where ready_ms is not null and hd)::int as hd,
          percentile_disc(0.5) within group(order by ready_ms)::int as p50_ms,
          percentile_disc(0.9) within group(order by ready_ms)::int as p90_ms,
          count(*) filter(where needs_review)::int as review,
          count(*) filter(where settlement_status not in ('settled','released')
            and (requested_at is null or requested_at <= ${dbMillis}-600000))::int as overdue,
          count(*) filter(where settlement_status='settled' and actual_cost > reserved)::int as over_hold,
          coalesce(sum(net_cost),0) as ledger_spent,
          coalesce(sum(reserved) filter(where settlement_status not in ('settled','released')),0) as ledger_held
        from measured
      )
      select to_char(d,'YYYY-MM-DD') as day,coalesce(attempts,0) as parses,coalesce(successes,0) as parsed,
        intents,accepted,ready,audio,hd,p50_ms,p90_ms,review,overdue,over_hold,
        successes::float8/nullif(attempts,0) as parse_rate,
        ready::float8/nullif(accepted,0) as ready_rate,
        suspected_repeats, suspected_repeats::float8/nullif(paid,0) as repeat_rate,
        case when d >= ${utcDay}-1 then anomalies end as quota_anomalies,
        case when d >= ${utcDay}-1 then anomalies::float8/nullif(owners,0) end as quota_anomaly_rate,
        coalesce(spent,0)::text as spent,coalesce(reserved,0)::text as held,
        (ledger_spent <> coalesce(spent,0) or ledger_held <> coalesce(reserved,0)) as mismatch
      from selected cross join totals cross join quota_check cross join repeats left join ${budgets} on budget_day=d
      left join ${parseStats} on day=d`)
    return result.rows[0]
  })
}

export async function reportPreviousDay() {
  const stats = await dailySummary()
  console.info("[media] daily summary", stats)
  if (
    stats.mismatch ||
    stats.review ||
    stats.overdue ||
    stats.over_hold ||
    stats.suspected_repeats ||
    stats.quota_anomalies
  ) {
    await alertOperations("daily_review", {
      day: String(stats.day),
      review: Number(stats.review),
      overdue: Number(stats.overdue),
      overHold: Number(stats.over_hold),
      suspectedRepeats: Number(stats.suspected_repeats),
      quotaAnomalies: Number(stats.quota_anomalies),
      mismatch: Number(stats.mismatch),
    })
  }
}
