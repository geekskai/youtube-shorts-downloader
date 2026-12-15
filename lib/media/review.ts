import { and, eq, or, sql } from "drizzle-orm"
import { z } from "zod"
import { adjustments, budgets, operations, tasks } from "../db/schema"
import { MediaError } from "./errors"
import { dbMillis, lock, pendingTask, storage } from "./store"

const uuid = z.string().uuid()
export const evidence = z
  .object({
    owner: uuid,
    taskId: uuid,
    recordId: z.string().regex(/^\d+$/),
    evidenceId: z.string().trim().min(1).max(128),
    revision: z.number().int().positive().max(2147483647),
    finalCost: z.number().int().safe().nonnegative(),
    reason: z.string().trim().min(1).max(300),
  })
  .strict()

// A human must verify the request-to-record mapping independently. A null
// record is allowed only for an explicit no-charge determination.
const firstEvidence = evidence
  .extend({
    recordId: evidence.shape.recordId.nullable(),
    videoId: z.string().regex(/^[\w-]{11}$/),
    resourceType: z.enum(["short", "video", "audio"]),
    formatId: z.string().min(1).max(128),
  })
  .refine((e) => e.recordId !== null || e.finalCost === 0)

export async function resolveUnsettled(input: unknown) {
  const proof = firstEvidence.parse(input)
  const { owner, taskId, recordId, evidenceId, finalCost, revision, reason } = proof
  return storage("resolve missing receipt", (db) =>
    db.transaction(async (tx) => {
      await lock(tx, "owner:" + owner)
      const where = and(eq(operations.owner, owner), eq(operations.taskId, taskId))
      const [row] = await tx.select().from(operations).where(where).for("update")
      if (
        !row ||
        row.videoId !== proof.videoId ||
        row.resourceType !== proof.resourceType ||
        row.formatId !== proof.formatId ||
        (row.recordId !== null && row.recordId !== recordId)
      ) {
        throw new MediaError("conflict", 409)
      }
      const [prior] = await tx
        .select()
        .from(adjustments)
        .where(
          and(
            eq(adjustments.owner, owner),
            eq(adjustments.taskId, taskId),
            eq(adjustments.evidenceId, evidenceId)
          )
        )
      if (
        prior &&
        prior.revision === revision &&
        prior.finalCost === finalCost &&
        prior.reason === reason &&
        row.recordId === recordId
      )
        return "duplicate"
      if (
        prior ||
        row.status !== "reconciliation_required" ||
        row.cost !== null ||
        !["sending", "accepted"].includes(row.send)
      )
        throw new MediaError("conflict", 409)

      // Move the original hold and append evidence atomically. An expired or
      // deleted user task must never be recreated to settle a provider cost.
      await tx
        .update(operations)
        .set({
          send: recordId === null ? "rejected" : "accepted",
          status: recordId === null ? "released" : "settled",
          recordId,
          cost: finalCost,
          netCost: finalCost,
          // Manual first settlement also leaves independent history recovery due.
          review: row.deferredFee !== null,
          nextCheck: row.deferredFee !== null ? dbMillis : null,
        })
        .where(where)
      await tx
        .update(budgets)
        .set({
          reserved: sql`${budgets.reserved}-${row.reserved}`,
          spent: sql`${budgets.spent}+${finalCost}`,
        })
        .where(eq(budgets.day, row.day))
      await tx.insert(adjustments).values({
        owner,
        taskId,
        evidenceId,
        revision,
        reason,
        finalCost,
        delta: finalCost,
        createdAt: dbMillis,
      })
      if (recordId === null) {
        await tx
          .update(tasks)
          .set({
            data: sql`(${tasks.data} - 'file') || '{"status":"failed","error":"retry"}'::jsonb`,
          })
          .where(and(eq(tasks.owner, owner), eq(tasks.taskId, taskId), pendingTask))
      }
      return recordId === null ? "released" : "settled"
    })
  )
}

// Keyset pagination remains stable as earlier tasks leave the queue.
// Only expose fields needed to identify the original operation.
export async function listCostReviews(
  options: { after?: string; taskId?: string; limit?: number } = {}
) {
  const limit = z
    .number()
    .int()
    .min(1)
    .max(100)
    .parse(options.limit ?? 100)
  const cursor = options.after ? z.tuple([uuid, uuid]).parse(options.after.split(":")) : undefined
  const target = options.taskId ? uuid.parse(options.taskId) : undefined
  const rows = await storage("list reviews", (db) =>
    db
      .select({
        owner: operations.owner,
        taskId: operations.taskId,
        day: operations.day,
        status: operations.status,
        videoId: operations.videoId,
        resourceType: operations.resourceType,
        formatId: operations.formatId,
        recordId: operations.recordId,
        header: operations.headerCost,
        body: operations.bodyCost,
        history: operations.historyCost,
        deferredFee: operations.deferredFee,
        initial: operations.cost,
        net: operations.netCost,
        reserved: operations.reserved,
      })
      .from(operations)
      .where(
        and(
          target
            ? eq(operations.taskId, target)
            : or(
                eq(operations.review, true),
                eq(operations.status, "settlement_pending"),
                eq(operations.status, "reconciliation_required")
              ),
          cursor
            ? sql`(${operations.owner},${operations.taskId}) > (${cursor[0]}::uuid,${cursor[1]}::uuid)`
            : undefined
        )
      )
      .orderBy(operations.owner, operations.taskId)
      .limit(limit + 1)
  )
  const last = rows[limit - 1]
  return {
    rows: rows.slice(0, limit),
    next: rows.length > limit ? last.owner + ":" + last.taskId : undefined,
  }
}
