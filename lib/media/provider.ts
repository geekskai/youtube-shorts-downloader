import { and, desc, eq, gt, isNull, lte, sql } from "drizzle-orm"
import { adjustments, budgets, operations, pauses, tasks } from "../db/schema"
import { MediaError } from "./errors"
import type { Format } from "./formats"
import { findRecord, matchesFormat } from "./lumox"
import { dbMillis, lock, pendingTask, rateLimit, storage } from "./store"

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
          gt(operations.nextCheck, dbMillis),
          // A different worker may have paused dispatch after reservation.
          sql`not exists (select 1 from ${pauses} where until_ms > ${dbMillis})`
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

// Storage-only retries. Both receipt settlement and publication are idempotent.
export async function retryWrite<T>(stage: string, write: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await write()
    } catch (error: unknown) {
      console.warn("[media] persistence failed", {
        stage,
        attempt,
        reason: error instanceof Error ? error.name : "unknown",
      })
      if (attempt >= 3 || (error instanceof MediaError && error.code === "conflict")) throw error
      await new Promise((resolve) => setTimeout(resolve, attempt * 50))
    }
  }
}

// Both paths have already matched the record, video, resource and quality.
// A missing MIME is inconclusive. A known mismatch vetoes a positive probe.
function deliveryFailure(item: { status: number; mime?: string | null }, format: Format) {
  if (item.status === 2) return "retry"
  if (item.status === 1 && item.mime && !matchesFormat(item.mime, format)) {
    return "invalid_format"
  }
}

// Persist the veto under the same lock as confirmReady, independently of
// the short-lived task copy. Never reverse an already committed ready debit.
export async function guardDelivery(
  owner: string,
  id: string,
  recordId: string,
  item: { status: number; mime?: string | null }
) {
  const live = and(
    eq(tasks.owner, owner),
    eq(tasks.taskId, id),
    gt(tasks.expiresAt, dbMillis),
    pendingTask
  )
  const failure = await retryWrite("delivery veto", () =>
    storage("delivery veto", (db) =>
      db.transaction(async (tx) => {
        await lock(tx, "owner:" + owner)
        const [task] = await tx.select({ data: tasks.data }).from(tasks).where(live)
        if (!task) return
        const reason = deliveryFailure(item, task.data.choice.format)
        if (!reason) return
        const [veto] = await tx
          .update(operations)
          .set({ deliveryError: sql`coalesce(${operations.deliveryError},${reason})` })
          .where(and(key(owner, id), eq(operations.recordId, recordId)))
          .returning({ reason: operations.deliveryError })
        if (!veto?.reason) throw new MediaError("conflict", 409)
        return veto.reason
      })
    )
  )
  if (!failure) return
  try {
    await retryWrite("reject file", () =>
      storage("reject file", (db) =>
        db.transaction(async (tx) => {
          await lock(tx, "owner:" + owner)
          await tx
            .update(tasks)
            .set({
              data: sql`(${tasks.data} - 'file') || jsonb_build_object('status','failed','error',${failure}::text)`,
            })
            .where(live)
        })
      )
    )
  } catch (error: unknown) {
    // All snapshots apply the durable veto, even after this cache write fails.
    console.warn("[media] rejected file pending cleanup", {
      id,
      reason: error instanceof Error ? error.name : "unknown",
    })
  }
  return failure
}

// Keep the first unresolved discrepancy until an operator closes the review.
// A later observation of the booked amount must not erase the reason for it.
function openDispute(row: typeof operations.$inferSelect) {
  return row.review && row.historyCost !== null && row.historyCost !== (row.netCost ?? row.cost)
}

export async function saveHistoryCost(owner: string, id: string, recordId: string, cost: number) {
  try {
    await retryWrite("history evidence", () => recordHistoryCost(owner, id, recordId, cost))
  } catch (error: unknown) {
    if (!(error instanceof MediaError) || error.code !== "service") throw error
    console.warn("[media] queue history recovery", { id, code: error.code })
    // Preserve the observation even if the file is deleted. Never demote a
    // settled operation or touch the budget when rescheduling an exact lookup.
    const where = and(
      key(owner, id),
      eq(operations.recordId, recordId),
      eq(operations.send, "accepted")
    )
    // Commit the retry independently. If writes to history_cost keep failing,
    // the scanner must still find this receipt after task expiry.
    await retryWrite("schedule history recovery", () =>
      storage("queue history recovery", (db) =>
        db
          .update(operations)
          .set({
            review: true,
            deferredFee: sql`coalesce(${operations.deferredFee},${cost})`,
            nextCheck: dbMillis,
          })
          .where(where)
      )
    )
    await storage("retain disputed amount", (db) =>
      db
        .update(operations)
        .set({ historyCost: operations.deferredFee })
        .where(
          and(
            where,
            eq(operations.review, true),
            sql`${operations.deferredFee} is not null`,
            sql`(${operations.historyCost} is null or ${operations.historyCost} = coalesce(${operations.netCost},${operations.cost}))`
          )
        )
    )
    throw error
  }
}

// Only an exact record match can supply a missing cost. History cannot
// overrule a verified charge or erase conflicting evidence from the POST.
async function recordHistoryCost(owner: string, id: string, recordId: string, cost: number) {
  if (!validCost(cost)) throw new MediaError("unknown", 502)
  await storage("history evidence", (db) =>
    db.transaction(async (tx) => {
      const where = key(owner, id)
      const [row] = await tx.select().from(operations).where(where).for("update")
      if (!row || row.recordId !== recordId || row.send !== "accepted")
        throw new MediaError("conflict", 409)
      // A failed write may have left the first observation in the retry
      // queue only. A later zero must never silently replace that charge.
      const first = row.deferredFee ?? cost
      if (row.cost !== null) {
        const booked = row.netCost ?? row.cost
        const observed = first !== booked ? first : cost
        // Keep unresolved evidence and do not reopen a manually closed case.
        if (row.historyCost === observed || openDispute(row)) {
          if (row.deferredFee !== null)
            await tx.update(operations).set({ deferredFee: null }).where(where)
          return
        }
        const mismatch = observed !== booked
        if (mismatch) console.warn("[media] history differs from booked cost", { id })
        await tx
          .update(operations)
          .set({ historyCost: observed, deferredFee: null, review: row.review || mismatch })
          .where(where)
        return
      }
      const initial = row.historyCost ?? first
      const conflict = [row.headerCost, row.bodyCost, first, cost].some(
        (value) => value !== null && value !== initial
      )
      if (conflict) console.warn("[media] conflicting history cost", { id })
      await tx
        .update(operations)
        .set({
          historyCost: first !== initial ? first : cost,
          deferredFee: null,
          cost: initial,
          review: conflict || initial > row.reserved,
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
          // Settling the POST does not finish a separately queued history read.
          nextCheck: sql`case when ${operations.deferredFee} is not null then ${dbMillis} end`,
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
  // A delivery check is independent of settlement. Its lease must never
  // change a booked charge back into an outstanding reservation.
  const settled = row.status === "settled"
  const [claimed] = await storage("claim reconciliation", async (db) =>
    db
      .update(operations)
      .set(
        settled
          ? { nextCheck: sql`${dbMillis} + 300000` }
          : {
              review: true,
              status: "reconciliation_required",
              // Missing records remain in the human queue. Remind once per day
              // without searching the shared history by video or dispatching again.
              nextCheck: recordId ? sql`${dbMillis} + 300000` : sql`${dbMillis} + 86400000`,
            }
      )
      .where(
        and(
          key(owner, taskId),
          eq(operations.send, row.send),
          eq(operations.status, row.status),
          row.nextCheck === null
            ? isNull(operations.nextCheck)
            : lte(operations.nextCheck, dbMillis)
        )
      )
      .returning({ id: operations.taskId, lease: operations.nextCheck })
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
  const final = match && [1, 2].includes(match.status) ? match : undefined
  const fee = final?.credits
  if (final) {
    // A delivery persistence error must not prevent retaining the fee.
    try {
      await guardDelivery(owner, taskId, recordId, final)
    } finally {
      if (fee !== undefined) await saveHistoryCost(owner, taskId, recordId, fee)
    }
  }
  if (nextPage !== row.historyPage) {
    await storage("advance history scan", (db) =>
      db
        .update(operations)
        .set({ historyPage: nextPage })
        .where(
          and(
            key(owner, taskId),
            eq(operations.historyPage, row.historyPage),
            eq(operations.status, settled ? "settled" : "reconciliation_required")
          )
        )
    )
  }
  if (settled) {
    // A deferred fee needs another scan even after cleanup. Ordinary live
    // deliveries are selected independently on each scheduled run.
    const lease = claimed.lease
    if (lease !== null) {
      await storage("finish delivery scan", (db) =>
        db
          .update(operations)
          .set({ nextCheck: null })
          .where(
            and(
              key(owner, taskId),
              eq(operations.status, "settled"),
              eq(operations.nextCheck, lease),
              isNull(operations.deferredFee)
            )
          )
      )
    }
    return fee !== undefined
  }
  if (fee === undefined) {
    console.warn("[media] cost still requires verification", { taskId })
    return false
  }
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
  // After a browser closes, live holds still need a failure check. Start
  // from short-lived tasks instead of scanning the entire settled ledger.
  // Reserve both slots and wall time for live files even with a full cost
  // backlog. When costs are quiet, deliveries can use the remaining slots.
  const deliveryLimit = Math.max(10, 50 - due.length)
  const deliveries = await storage("list pending deliveries", (db) =>
    db
      .select({ operation: operations })
      .from(tasks)
      .innerJoin(
        operations,
        and(eq(tasks.owner, operations.owner), eq(tasks.taskId, operations.taskId))
      )
      .where(
        and(
          gt(tasks.expiresAt, dbMillis),
          pendingTask,
          isNull(operations.deliveryError),
          sql`(${tasks.data}->>'requestedAt')::bigint <= ${dbMillis} - 30000`,
          eq(operations.status, "settled"),
          isNull(operations.nextCheck)
        )
      )
      .orderBy(tasks.expiresAt)
      .limit(deliveryLimit)
  )
  let completed = 0,
    failed = 0,
    scanned = 0
  // A history call may use most of the function time. Unvisited rows stay
  // due for the next scan; do not hold a transaction over an upstream lookup.
  const deadline = Date.now() + 24000
  async function scanBatch(rows: typeof due, until: number) {
    for (const row of rows) {
      if (scanned >= 50 || Date.now() >= until) break
      scanned++
      try {
        if (await reconcileOne(row, Math.max(1, Math.min(10000, until - Date.now())))) completed++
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
                  // A recovery enqueue can share this millisecond with the
                  // original receipt. Never postpone its independent retry.
                  isNull(operations.deferredFee),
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
  }
  await scanBatch(
    deliveries.map((item) => item.operation),
    due.length ? deadline - 16000 : deadline
  )
  await scanBatch(due, deadline)
  return { scanned, completed, failed }
}
