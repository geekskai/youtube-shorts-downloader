import { and, eq, gt, lte, sql } from "drizzle-orm"
import { getDb, withRecoveryConnection } from "../db/client"
import {
  budgets,
  operations,
  parses,
  pauses,
  rateEvents,
  requests,
  tasks,
  usage,
  type Parse,
} from "../db/schema"
import { MediaError } from "./errors"
import { DAILY_LIMIT, LINK_TTL_MS } from "./task"
import type { Account, Task } from "./tasks"

type Database = ReturnType<typeof getDb>
type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0]
const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)

// Read wall time after acquiring locks. Transaction start time may precede
// another worker's release of the very slot being claimed.
export const dbMillis = sql<number>`floor(extract(epoch from clock_timestamp()) * 1000)::bigint`
// Only a live, unconfirmed task can consume or release a free reservation.
export const pendingTask = sql`${tasks.data}->>'status' in ('creating','preparing','reconciling')`
async function databaseNow(db: Database | Transaction) {
  const result = await db.execute(sql`select ${dbMillis} as ms`)
  return Number(result.rows[0].ms)
}

// Drizzle errors may contain query parameters, signed URLs or credentials.
// Fail closed and expose only the operation name to diagnostics.
export async function storage<T>(name: string, run: (db: Database) => Promise<T>) {
  try {
    return await run(getDb())
  } catch (error: unknown) {
    if (error instanceof MediaError) throw error
    console.error("[media] storage failed", name, error instanceof Error ? error.name : "unknown")
    throw new MediaError("service", 503)
  }
}

export async function saveParse(owner: string, parsed: Parse) {
  await storage("save parse", async (db) => {
    await db.insert(parses).values({
      id: parsed.media.parseId,
      owner,
      data: parsed,
      expiresAt: sql`${dbMillis} + 1800000`,
    })
  })
}

export async function readParse(owner: string, id: string): Promise<Parse> {
  return storage("read parse", async (db) => {
    const [row] = await db
      .select({ data: parses.data })
      .from(parses)
      .where(and(eq(parses.owner, owner), eq(parses.id, id), gt(parses.expiresAt, dbMillis)))
    if (!row) throw new MediaError("expired", 410)
    return row.data
  })
}

// Transaction-scoped locks also protect the first request, before any row exists.
// Take the owner lock before the global creation limiter, then the daily budget.
export async function lock(tx: Transaction, key: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`)
}

async function takeRateSlot(tx: Transaction, scope: string, limit: number) {
  await lock(tx, "rate:" + scope)
  const now = await databaseNow(tx)
  const windowStart = now - 60000
  const [oldest] = await tx
    .select({ at: sql<number>`min(${rateEvents.at})`.mapWith(Number) })
    .from(rateEvents)
    .where(and(eq(rateEvents.scope, scope), gt(rateEvents.at, windowStart)))
    .having(sql`count(*) >= ${limit}`)
  if (oldest) throw new MediaError("busy", 429, oldest.at - windowStart)
  await tx.insert(rateEvents).values({ scope, at: now })
}

export async function rateLimit(scope: string, limit: number) {
  return storage("rate limit", (db) => db.transaction((tx) => takeRateSlot(tx, scope, limit)))
}

// Reserve the worst-case cost and persist an explicit dispatch intent in the
// same transaction as the task. Only the caller receiving a successful commit
// for a NEW intent may send a POST. A lost commit reply never grants that right.
async function reserveBudget(tx: Transaction, owner: string, task: Task) {
  // Only new intents need credentials. Keep existing downloads accessible
  // during maintenance and roll back both holds before claiming a dispatch.
  if (!process.env.LUMOX_API_KEY?.trim() || process.env.DOWNLOAD_CREATION_ENABLED === "false")
    throw new MediaError("service", 503)
  // This runs only for a new intent, after alias and live-file reuse.
  const [pause] = await tx
    .select({ until: pauses.until })
    .from(pauses)
    .where(gt(pauses.until, dbMillis))
    .orderBy(sql`${pauses.until} desc`)
    .limit(1)
  if (pause) throw new MediaError("paused", 503, Math.max(1, pause.until - task.requestedAt))
  const ceiling = Number(process.env.LUMOX_MAX_CREATE_COST ?? 10)
  if (!Number.isSafeInteger(ceiling) || ceiling < 1 || ceiling > 2147483647)
    throw new MediaError("service", 503)
  const limit = Number(process.env.LUMOX_DAILY_CREDITS)
  if (!Number.isSafeInteger(limit) || limit < ceiling) throw new MediaError("service", 503)
  await takeRateSlot(tx, "create", 20)
  const key = day(task.requestedAt)
  const [reserved] = await tx
    .insert(budgets)
    .values({ day: key, reserved: ceiling })
    .onConflictDoUpdate({
      target: budgets.day,
      set: { reserved: sql`${budgets.reserved} + ${ceiling}` },
      setWhere: sql`${budgets.spent} + ${budgets.reserved} <= ${limit - ceiling}`,
    })
    .returning({ day: budgets.day })
  if (!reserved) throw new MediaError("service", 503)
  await tx.insert(operations).values({
    owner,
    taskId: task.id,
    day: key,
    reserved: ceiling,
    requestedAt: task.requestedAt,
    hd:
      task.choice.type !== "audio" &&
      Number(/^(\d+)p/i.exec(task.choice.format.quality)?.[1]) >= 720,
    videoId: task.choice.videoId,
    resourceType: task.choice.type,
    formatId: task.choice.format.id,
    nextCheck: task.requestedAt + 35000,
  })
}

// One snapshot for quota, live tasks and the requested alias only. A settled
// task can be purged without losing the daily count or authorizing a replay.
async function snapshot(
  db: Transaction,
  owner: string,
  id: string | undefined,
  now: number
): Promise<Account & { now: number }> {
  const today = day(now)
  // Persist expiry before another reservation can consume the released slot.
  // Never resurrect a file or a hold if a subsequent clock sample goes back.
  await db.execute(sql`update download_tasks
    set data=(data - 'file') || '{"status":"expired"}'::jsonb
    where owner=${owner} and expires_at <= ${now} and data->>'status' <> 'expired'`)
  const [row] = await db
    .select({
      used: sql<number>`coalesce((select used from ${usage} where owner=${owner} and quota_day=${today}),0)`,
      // The provider veto commits before the task copy. Even if that copy
      // failed, neither a late probe nor a new reservation may ignore it.
      recent: sql<Task[] | null>`(select jsonb_agg(
        case when ${pendingTask} and ${operations.deliveryError} is not null
          then (data - 'file') || jsonb_build_object('status','failed','error',${operations.deliveryError})
          else data end order by expires_at)
        from ${tasks} left join ${operations} using (owner,task_id)
        where owner=${owner} and expires_at > ${id ? now - LINK_TTL_MS : now})`,
      original: sql<
        string | null
      >`(select task_id from ${requests} where owner=${owner} and request_id=${id ?? null})`,
    })
    .from(sql`(values (1)) as snapshot(n)`)
  return {
    now,
    tasks: row.recent ?? [],
    used: { [today]: row.used },
    requests: id && row.original ? { [id]: { taskId: row.original } } : {},
  }
}

async function readSnapshot(db: Database, owner: string, id?: string) {
  return db.transaction(async (tx) => {
    await lock(tx, "owner:" + owner)
    return snapshot(tx, owner, id, await databaseNow(tx))
  })
}

// A dropped connection after COMMIT must never replay the reservation or
// its billable call. Query the original alias using an independent session.
export async function recoverReservation(owner: string, id: string) {
  return storage("recover reservation", () =>
    withRecoveryConnection((db) => readSnapshot(db, owner, id))
  )
}

export async function readAccount(owner: string, id?: string) {
  return storage("read account", (db) => readSnapshot(db, owner, id))
}

// A transition can modify only its requested task (or the canonical task of
// an alias). No network side effects are allowed inside this callback.
export async function atomic<T>(
  owner: string,
  id: string,
  apply: (account: Account, now: number) => T
) {
  return storage("task transition", (db) =>
    db.transaction(async (tx) => {
      await lock(tx, "owner:" + owner)
      const now = await databaseNow(tx)
      const account = await snapshot(tx, owner, id, now)
      const mapped = account.requests?.[id]?.taskId
      const original = account.tasks.find((t) => t.id === (mapped ?? id))
      const before = JSON.stringify(original)
      const readyAt = original?.readyAt
      const result = apply(account, now)
      const target = account.requests?.[id]?.taskId
      if (!mapped && target) {
        await tx.insert(requests).values({ owner, requestId: id, taskId: target })
      }
      if (!original && target === id) {
        const task = account.tasks.find((t) => t.id === id)
        if (!task) throw new MediaError("service", 503)
        await reserveBudget(tx, owner, task)
        await tx.insert(tasks).values({ owner, taskId: id, data: task, expiresAt: task.expiresAt })
      } else if (original && JSON.stringify(original) !== before) {
        const settling = readyAt === undefined && original.readyAt !== undefined
        const [changed] = await tx
          .update(tasks)
          .set({ data: original })
          .where(
            and(
              eq(tasks.owner, owner),
              eq(tasks.taskId, original.id),
              settling ? and(gt(tasks.expiresAt, dbMillis), pendingTask) : undefined
            )
          )
          .returning({ id: tasks.taskId })
        if (!changed) throw new MediaError("expired", 410)
        if (settling) {
          // Increment the original day in SQL. The current-day snapshot may not
          // include yesterday's previous downloads when this probe crosses UTC.
          const [debited] = await tx
            .insert(usage)
            .values({ owner, day: day(original.requestedAt), used: 1 })
            .onConflictDoUpdate({
              target: [usage.owner, usage.day],
              set: { used: sql`${usage.used} + 1` },
              setWhere: sql`${usage.used} < ${DAILY_LIMIT}`,
            })
            .returning({ used: usage.used })
          if (!debited) throw new MediaError("limit", 429)
          // Record a sample only on the same committed transition as the
          // debit. Replays, saves and later temporary file cleanup cannot skew it.
          await tx
            .update(operations)
            .set({ readyMs: Math.max(0, now - original.createdAt) })
            .where(and(eq(operations.owner, owner), eq(operations.taskId, original.id)))
        }
      }
      return result
    })
  )
}

// Expiry is checked on every read, independent of the cleanup schedule.
// Never erase request tombstones or outstanding charges alongside temporary URLs.
export async function cleanExpiredMedia() {
  return storage("cleanup", (db) =>
    db.transaction(async (tx) => {
      const now = await databaseNow(tx)
      await tx.delete(rateEvents).where(lte(rateEvents.at, now - 60000))
      await tx.delete(parses).where(lte(parses.expiresAt, now))
      await tx.delete(tasks).where(lte(tasks.expiresAt, now - LINK_TTL_MS))
      await tx.delete(usage).where(lte(usage.day, day(now - 2 * 86400000)))
    })
  )
}
