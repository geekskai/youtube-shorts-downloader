import { and, desc, eq, gt, lte, sql } from "drizzle-orm"
import { adjustments, budgets, operations, tasks } from "../db/schema"
import { MediaError } from "./errors"
import { findRecord } from "./lumox"
import { dbMillis, lock, rateLimit, storage } from "./store"

export type ProviderReceipt = {
  recordId: string
  cost?: number
  reported?: number
  headerCost?: number
  bodyCost?: number
  review?: boolean
}
const key = (owner: string, id: string) =>
  and(eq(operations.owner, owner), eq(operations.taskId, id))
const validCost = (cost: number) => Number.isSafeInteger(cost) && cost >= 0

// A committed reservation alone is not permission to POST. Never take over
// a previous 'sending' operation, even after a timeout or lost UPDATE reply.
export async function claimDispatch(owner: string, id: string) {
  return storage("dispatch", async (db) => {
    const [row] = await db
      .update(operations)
      .set({ send: "sending", nextCheck: sql`${dbMillis} + 35000` })
      .where(
        and(
          key(owner, id),
          eq(operations.send, "reserved"),
          eq(operations.status, "reserved"),
          gt(operations.nextCheck, dbMillis)
        )
      )
      .returning({ taskId: operations.taskId })
    return !!row
  })
}

// Cancel only when no worker could have sent a request, or Lumox explicitly
// declined it. Close both holds under the same lock as download creation.
export async function releaseCreation(owner: string, id: string, declined = false) {
  return storage("cancel reservation", (db) =>
    db.transaction(async (tx) => {
      await lock(tx, "owner:" + owner)
      const [row] = await tx
        .update(operations)
        .set({
          send: declined ? "rejected" : "cancelled",
          status: "released",
          nextCheck: null,
          cost: 0,
          netCost: 0,
        })
        .where(
          and(
            key(owner, id),
            eq(operations.send, declined ? "sending" : "reserved"),
            eq(operations.status, "reserved")
          )
        )
        .returning()
      if (!row) return false
      await tx
        .update(budgets)
        .set({ reserved: sql`${budgets.reserved} - ${row.reserved}` })
        .where(eq(budgets.day, row.day))
      await tx
        .update(tasks)
        .set({ data: sql`${tasks.data} || '{"status":"failed","error":"retry"}'::jsonb` })
        .where(and(eq(tasks.owner, owner), eq(tasks.taskId, id)))
      return true
    })
  )
}

// Store anomalous fee evidence without claiming a provider record. A missing
// record requires operator verification and cannot be resolved by a repost.
export async function flagUnverified(
  owner: string,
  id: string,
  headerCost?: number,
  bodyCost?: number
) {
  await storage("flag unverified fee", (db) =>
    db
      .update(operations)
      .set({
        headerCost,
        bodyCost,
        review: true,
        status: "reconciliation_required",
        nextCheck: sql`${dbMillis} + 86400000`,
      })
      .where(and(key(owner, id), eq(operations.send, "sending")))
  )
}

// Persist the receipt and pending settlement together, independently of file
// publication. Untrusted MIME does not discard the evidence of a real charge.
export async function recordOutcome(owner: string, id: string, receipt: ProviderReceipt) {
  const { recordId, cost, reported, headerCost, bodyCost } = receipt
  if (cost !== undefined && !validCost(cost)) throw new MediaError("unknown", 502)
  await storage("provider receipt", (db) =>
    db.transaction(async (tx) => {
      const where = key(owner, id)
      const [row] = await tx.select().from(operations).where(where).for("update")
      if (
        !row ||
        !["sending", "accepted"].includes(row.send) ||
        (row.recordId && row.recordId !== recordId)
      )
        throw new MediaError("conflict", 409)
      if (row.cost !== null) {
        if (row.cost !== cost) throw new MediaError("conflict", 409)
        return
      }
      await tx
        .update(operations)
        .set({
          send: "accepted",
          recordId,
          headerCost,
          // History can supply a later cost, never rewrite the original response.
          bodyCost: row.recordId ? row.bodyCost : headerCost === undefined ? cost : bodyCost,
          cost: cost ?? null,
          review:
            receipt.review === true ||
            reported !== undefined ||
            cost === undefined ||
            cost > row.reserved,
          status: cost === undefined ? "reconciliation_required" : "settlement_pending",
          nextCheck: dbMillis,
        })
        .where(where)
    })
  )
}

// Only an exact record match can supply a missing cost. History cannot
// overrule a verified charge or erase conflicting evidence from the POST.
export async function recordHistoryCost(owner: string, id: string, recordId: string, cost: number) {
  if (!validCost(cost)) throw new MediaError("unknown", 502)
  await storage("history evidence", (db) =>
    db.transaction(async (tx) => {
      const where = key(owner, id)
      const [row] = await tx.select().from(operations).where(where).for("update")
      if (!row || row.recordId !== recordId || row.send !== "accepted")
        throw new MediaError("conflict", 409)
      if (row.cost !== null) {
        // Repeated history must not reopen a review already closed by an operator.
        if (row.historyCost === cost) return
        const mismatch = cost !== (row.netCost ?? row.cost)
        if (mismatch) console.warn("[media] history differs from booked cost", { id })
        await tx
          .update(operations)
          .set({ historyCost: cost, review: row.review || mismatch })
          .where(where)
        return
      }
      const conflict = [row.headerCost, row.bodyCost].some(
        (value) => value !== null && value !== cost
      )
      if (conflict) console.warn("[media] conflicting history cost", { id })
      await tx
        .update(operations)
        .set({
          historyCost: cost,
          cost,
          review: conflict || cost > row.reserved,
          status: "settlement_pending",
          nextCheck: dbMillis,
        })
        .where(where)
    })
  )
}

export async function readReceipt(owner: string, id: string): Promise<ProviderReceipt | null> {
  return storage("read receipt", async (db) => {
    const [row] = await db.select().from(operations).where(key(owner, id))
    if (!row?.recordId) return null
    const reported =
      row.headerCost !== null && row.bodyCost !== row.headerCost
        ? (row.bodyCost ?? undefined)
        : undefined
    return { recordId: row.recordId, cost: row.cost ?? undefined, reported }
  })
}

// This compare-and-set is shared by creation, status checks and the scheduler.
// Retrying a lost COMMIT cannot charge the budget twice or change a user slot.
export async function settlePending(owner: string, id: string) {
  return storage("settlement", (db) =>
    db.transaction(async (tx) => {
      const [row] = await tx
        .update(operations)
        .set({
          status: "settled",
          netCost: operations.cost,
          nextCheck: null,
        })
        .where(and(key(owner, id), eq(operations.status, "settlement_pending")))
        .returning()
      if (!row) return false
      if (row.cost === null) throw new MediaError("unknown", 502)
      if (row.cost > row.reserved)
        console.error("[media] charge exceeded hold", { id, cost: row.cost })
      await tx
        .update(budgets)
        .set({
          reserved: sql`${budgets.reserved} - ${row.reserved}`,
          spent: sql`${budgets.spent} + ${row.cost}`,
        })
        .where(eq(budgets.day, row.day))
      return true
    })
  )
}

export type Evidence = {
  owner: string
  taskId: string
  recordId: string
  evidenceId: string
  revision: number
  finalCost: number
  reason: string
}

// Operator-verified evidence only. Provider history has no reliable revision
// for conflicting amounts, so a failed file or an empty fee never implies a refund.
export async function applyConfirmedCost(input: Evidence) {
  const { owner, taskId, recordId, evidenceId, revision, finalCost, reason } = input
  if (
    !validCost(finalCost) ||
    !Number.isSafeInteger(revision) ||
    revision < 1 ||
    !evidenceId.trim() ||
    !reason.trim()
  )
    throw new MediaError("invalid_format")
  return storage("provider adjustment", (db) =>
    db.transaction(async (tx) => {
      const where = key(owner, taskId)
      const [row] = await tx.select().from(operations).where(where).for("update")
      if (!row || row.recordId !== recordId || row.status !== "settled" || row.netCost === null)
        throw new MediaError("conflict", 409)
      const history = and(eq(adjustments.owner, owner), eq(adjustments.taskId, taskId))
      const [prior] = await tx
        .select()
        .from(adjustments)
        .where(and(history, eq(adjustments.evidenceId, evidenceId)))
      if (prior && prior.finalCost === finalCost && prior.revision === revision) return "duplicate"
      const [last] = await tx
        .select({ revision: adjustments.revision })
        .from(adjustments)
        .where(history)
        .orderBy(desc(adjustments.revision))
        .limit(1)
      if (prior || (last && revision <= last.revision)) {
        await tx.update(operations).set({ review: true }).where(where)
        return "review"
      }
      const delta = finalCost - row.netCost
      await tx.insert(adjustments).values({
        owner,
        taskId,
        evidenceId,
        revision,
        delta,
        finalCost,
        reason,
        createdAt: dbMillis,
      })
      await tx
        .update(budgets)
        .set({ spent: sql`${budgets.spent} + ${delta}` })
        .where(eq(budgets.day, row.day))
      await tx.update(operations).set({ netCost: finalCost, review: false }).where(where)
      return "adjusted"
    })
  )
}

// Claim a short scan window before a records lookup. No transaction spans a
// network call. Missing proof goes to operator review, never another POST.
async function reconcileOne(row: typeof operations.$inferSelect, timeoutMs: number) {
  const { owner, taskId, recordId } = row
  if (row.status === "settlement_pending") return settlePending(owner, taskId)
  if (row.send === "reserved") return releaseCreation(owner, taskId)
  const [claimed] = await storage("claim reconciliation", async (db) =>
    db
      .update(operations)
      .set({
        review: true,
        status: "reconciliation_required",
        // Missing records remain in the human queue. Remind once per day
        // without searching the shared history by video or dispatching again.
        nextCheck: recordId ? sql`${dbMillis} + 900000` : sql`${dbMillis} + 86400000`,
      })
      .where(
        and(
          key(owner, taskId),
          eq(operations.send, row.send),
          eq(operations.status, row.status),
          lte(operations.nextCheck, dbMillis)
        )
      )
      .returning({ id: operations.taskId })
  )
  if (!claimed) return false
  if (!recordId) {
    console.warn("[media] unresolved creation requires verification", { taskId })
    return false
  }
  const { item: match, nextPage } = await findRecord(
    { ...row, recordId },
    () => rateLimit("free", 500),
    row.historyPage,
    timeoutMs
  )
  if (nextPage !== row.historyPage) {
    await storage("advance history scan", (db) =>
      db
        .update(operations)
        .set({ historyPage: nextPage })
        .where(
          and(
            key(owner, taskId),
            eq(operations.historyPage, row.historyPage),
            eq(operations.status, "reconciliation_required")
          )
        )
    )
  }
  if (match?.status === 2) {
    // The browser may already be closed. Release only an active user hold,
    // leaving the operation and its fee evidence intact for reconciliation.
    await storage("failed delivery", (db) =>
      db.transaction(async (tx) => {
        await lock(tx, "owner:" + owner)
        await tx
          .update(tasks)
          .set({
            data: sql`(${tasks.data} - 'file') || '{"status":"failed","error":"retry"}'::jsonb`,
          })
          .where(
            and(
              eq(tasks.owner, owner),
              eq(tasks.taskId, taskId),
              gt(tasks.expiresAt, dbMillis),
              sql`${tasks.data}->>'status' in ('creating','preparing','reconciling')`
            )
          )
      })
    )
  }
  if (match?.credits == null || !validCost(match.credits) || ![1, 2].includes(match.status)) {
    console.warn("[media] cost still requires verification", { taskId })
    return false
  }
  await recordHistoryCost(owner, taskId, recordId, match.credits)
  return settlePending(owner, taskId)
}

export async function reconcileDownloads() {
  const due = await storage("list reconciliation", async (db) =>
    db
      .select()
      .from(operations)
      .where(lte(operations.nextCheck, dbMillis))
      // Settle durable receipts before slower upstream reads, including when
      // a backlog contains more than one batch of missing receipts.
      .orderBy(
        sql`case when ${operations.status}='settlement_pending' then 0 else 1 end`,
        operations.nextCheck,
        operations.taskId
      )
      .limit(50)
  )
  let completed = 0,
    failed = 0,
    scanned = 0
  // A history call may use most of the function time. Unvisited rows stay
  // due for the next scan; do not hold a transaction over an upstream lookup.
  const deadline = Date.now() + 24000
  for (const row of due) {
    if (Date.now() >= deadline) break
    scanned++
    try {
      if (await reconcileOne(row, Math.max(1, Math.min(10000, deadline - Date.now())))) completed++
    } catch (error: unknown) {
      failed++
      // A poison row must not occupy the first page forever. Only postpone
      // the unchanged attempt; concurrent settlements keep their final state.
      const originalCheck = row.nextCheck
      if (originalCheck !== null) {
        await storage("defer failed scan", (db) =>
          db
            .update(operations)
            .set({ review: true, nextCheck: sql`${dbMillis} + 900000` })
            .where(
              and(
                key(row.owner, row.taskId),
                eq(operations.status, row.status),
                eq(operations.nextCheck, originalCheck)
              )
            )
        )
      }
      console.error("[media] reconciliation deferred", {
        taskId: row.taskId,
        reason: error instanceof Error ? error.name : "unknown",
      })
    }
  }
  return { scanned, completed, failed }
}
