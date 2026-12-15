import {
  IncompleteRecord,
  createFile,
  probe,
  findRecord,
  DeclinedCreation,
  UnverifiedCreation,
  validFile,
  matchesFormat,
  type Selection,
} from "./lumox"
import { MediaError, type Failure } from "./errors"
import { tooLarge, type ParsedMedia, type MediaType } from "./formats"
import { DAILY_LIMIT, LINK_TTL_MS, pollingDelay, type TaskStatus, type TaskView } from "./task"
import { atomic, readAccount, readParse, rateLimit, recoverReservation } from "./store"
import {
  claimDispatch,
  releaseCreation,
  recordOutcome,
  saveHistoryCost,
  guardDelivery,
  retryWrite,
  flagUnverified,
  settlePending,
  readReceipt,
  type ProviderReceipt,
} from "./provider"

export type Task = {
  id: string
  choice: Selection
  media: ParsedMedia
  requestedAt: number
  createdAt: number
  readyAt?: number
  expiresAt: number
  status: TaskStatus
  nextCheck: number
  nextHistory?: number
  historyPage?: number
  file?: string
  recordId?: string
  cost?: number
  reported?: number
  error?: Failure
}

export type Account = {
  tasks: Task[]
  used: Record<string, number>
  requests?: Record<string, { taskId: string }>
}
const day = (time: number) => new Date(time).toISOString().slice(0, 10)
const active = (t: Task, now: number) =>
  t.status !== "expired" && t.status !== "failed" && t.expiresAt > now
const pending = (t: Task, now: number) => active(t, now) && t.status !== "ready"

export function quota(account: Account, now: number) {
  const today = day(now)
  const used = account.used[today] ?? 0
  const holds = account.tasks.filter((t) => pending(t, now) && day(t.requestedAt) === today).length
  return {
    limit: DAILY_LIMIT,
    used,
    pending: holds,
    remaining: Math.max(0, DAILY_LIMIT - used - holds),
    resetAt: Date.parse(today + "T00:00:00Z") + 86400000,
  }
}

function view(t: Task, now: number): TaskView {
  return {
    downloadId: t.id,
    status: t.expiresAt <= now ? "expired" : t.status,
    createdAt: t.createdAt,
    readyAt: t.readyAt,
    expiresAt: t.expiresAt,
    retryAfterMs: Math.max(0, t.nextCheck - now),
    videoId: t.choice.videoId,
    format: t.choice.format,
    error: t.error,
  }
}

function getTask(account: Account, id: string) {
  const taskId = account.requests?.[id]?.taskId ?? id
  const task = account.tasks.find((t) => t.id === taskId)
  if (!task) throw new MediaError("expired", 410)
  return task
}

// Pure transition, safe to repeat under the owner lock. Never make a billable call here.
export function reserve(
  account: Account,
  choice: Selection,
  media: ParsedMedia,
  id: string,
  now: number
) {
  // Map both the first request and every reuse to the original task in the
  // same transaction. A forgotten file must return 410, never authorize a second POST.
  const requests = (account.requests ??= {})
  const existing = requests[id] ? getTask(account, id) : account.tasks.find((t) => t.id === id)
  function remember(taskId: string) {
    requests[id] ??= { taskId }
  }
  const same = (t: Task) =>
    t.choice.videoId === choice.videoId &&
    t.choice.type === choice.type &&
    t.choice.format.id === choice.format.id
  if (existing && !same(existing)) throw new MediaError("conflict", 409)
  const original = existing ?? account.tasks.find((t) => same(t) && active(t, now))
  if (original) {
    remember(original.id)
    return { task: view(original, now), quota: quota(account, now), reused: true }
  }
  if (quota(account, now).remaining < 1) throw new MediaError("limit", 429)
  const task: Task = {
    choice,
    media,
    id,
    status: "creating",
    requestedAt: now,
    createdAt: now,
    expiresAt: now + LINK_TTL_MS,
    nextCheck: now + 3000,
  }
  remember(id)
  account.tasks.push(task)
  return { task: view(task, now), quota: quota(account, now), reused: false }
}

// Debit the reservation's UTC day exactly once, including when a probe crosses midnight.
export function confirmReady(account: Account, t: Task, now: number) {
  if (!pending(t, now) || !t.file) return
  const key = day(t.requestedAt)
  account.used[key] = (account.used[key] ?? 0) + 1
  t.status = "ready"
  t.readyAt = now
  t.nextCheck = 0
}

type CreateInput = { requestId: string; parseId: string; type: MediaType; formatId: string }
export async function startDownload(owner: string, input: CreateInput) {
  const parsed = await readParse(owner, input.parseId)
  const media = parsed.media
  const list = input.type === "audio" ? media.audios : media.videos
  const format = list.find((f) => f.id === input.formatId)
  if (
    !format ||
    !format.extension ||
    !matchesFormat(format.mime, format) ||
    media.isLive ||
    tooLarge(format)
  )
    throw new MediaError("invalid_format")
  const choice: Selection = {
    url: parsed.url,
    videoId: media.videoId,
    type: input.type === "audio" ? "audio" : media.kind,
    format,
  }
  // PostgreSQL canonicalizes UUIDs. Store the same casing in the task snapshot.
  const id = input.requestId.toLowerCase()
  let reserved: ReturnType<typeof reserve>
  try {
    reserved = await atomic(owner, id, (account, now) => reserve(account, choice, media, id, now))
  } catch (error: unknown) {
    if (!(error instanceof MediaError) || error.code !== "service") throw error
    const account = await recoverReservation(owner, id)
    if (!account.requests?.[id]) throw error
    // Inspect a committed request only. Its unsent intent can be safely
    // cancelled by reconciliation; a possible send must never be repeated.
    return reserve(account, choice, media, id, account.now)
  }
  if (reserved.reused) return reserved

  // The transaction committed the dispatch intent, free slot and provider budget.
  // Only this caller may send the POST, even if the response never arrives.
  if (!(await claimDispatch(owner, id))) {
    // Cancellation compares the unsent state. A worker already sending a
    // request keeps its reservation even if another worker loses the claim.
    if (await releaseCreation(owner, id)) throw new MediaError("paused", 503)
    throw new MediaError("conflict", 409)
  }
  let result: Awaited<ReturnType<typeof createFile>>
  try {
    result = await createFile(choice)
  } catch (error: unknown) {
    if (error instanceof IncompleteRecord) {
      return persistCreation(owner, id, {
        recordId: error.recordId,
        // A zero header contradicted by a positive body on a failed request
        // is not a verified refusal. Retain both values for exact lookup.
        cost:
          error.rejected && error.cost === 0 && error.reported !== undefined
            ? undefined
            : error.cost,
        reported: error.reported,
        headerCost: error.headerCost,
        bodyCost: error.bodyCost,
        review: error.rejected,
      })
    }
    // A transport failure is not proof of a refund. Preserve its budget hold.
    if (error instanceof DeclinedCreation) {
      await retryWrite("declined creation", () => releaseCreation(owner, id, true))
      throw error
    }
    // Once the POST may have left the process, even a database outage must
    // preserve the recovery handle. Retry local writes only.
    try {
      if (error instanceof UnverifiedCreation) {
        await retryWrite("unverified fee", () =>
          flagUnverified(owner, id, error.headerCost, error.bodyCost)
        )
      }
      console.warn("[media] creation awaits reconciliation", { id })
      return await retryWrite("ambiguous creation", () =>
        atomic(owner, id, (account, now) => {
          const t = getTask(account, id)
          if (pending(t, now)) {
            t.status = "reconciling"
            t.error = "unknown"
            t.nextCheck = now + 5000
          }
          return { task: view(t, now), quota: quota(account, now), reused: false }
        })
      )
    } catch (writeError: unknown) {
      console.error("[media] unresolved dispatch", {
        id,
        reason: writeError instanceof Error ? writeError.name : "unknown",
      })
      throw new MediaError("unknown", 502)
    }
  }
  const { url, ...proof } = result
  return persistCreation(owner, id, proof, url)
}

// A valid receipt can outlive the file and the browser. Leave the operation
// pending after bounded retries; status checks and Cron use the same CAS.
async function trySettlement(owner: string, id: string) {
  try {
    await retryWrite("settlement", () => settlePending(owner, id))
  } catch (error: unknown) {
    console.warn("[media] settlement deferred", {
      id,
      reason: error instanceof Error ? error.name : "unknown",
    })
  }
}

async function persistCreation(owner: string, id: string, receipt: ProviderReceipt, url?: string) {
  try {
    // Commit the trusted record and settlement intent before publishing a URL.
    // An interrupted publication is recoverable from that receipt alone.
    await retryWrite("receipt", () => recordOutcome(owner, id, receipt))
    if (receipt.cost !== undefined) await trySettlement(owner, id)
    return await retryWrite("task", () =>
      atomic(owner, id, (account, now) => {
        const t = getTask(account, id)
        if (pending(t, now) && !t.recordId) {
          Object.assign(t, receipt)
          t.file = url
          t.status = url ? "preparing" : "reconciling"
          // A validated URL is usable even if price confirmation is delayed.
          if (url && receipt.cost === undefined) t.nextHistory = now + 5000
          t.createdAt = now
          t.nextCheck = url ? 0 : now + 5000
        }
        return { task: view(t, now), quota: quota(account, now), reused: false }
      })
    )
  } catch (error: unknown) {
    console.error("[media] recovery required", {
      id,
      recordId: receipt.recordId,
      cost: receipt.cost,
      reason: error instanceof Error ? error.name : "unknown",
    })
    throw new MediaError("unknown", 502)
  }
}

type Update = Partial<
  Pick<Task, "status" | "recordId" | "file" | "cost" | "reported" | "error" | "historyPage">
>

// Match all ownership fields before using either the delivery result or cost.
// Failure to post an accounting entry must not mask a failed or usable file.
async function reconcile(owner: string, t: Task): Promise<Update> {
  if (!t.recordId) return {}
  const { item, nextPage } = await findRecord(
    {
      recordId: t.recordId,
      videoId: t.choice.videoId,
      resourceType: t.choice.type,
      formatId: t.choice.format.id,
    },
    () => rateLimit("free", 500),
    t.historyPage
  )
  const update: Update = { historyPage: nextPage }
  if (!item || ![1, 2].includes(item.status)) return update
  let failure
  try {
    failure = await guardDelivery(owner, t.id, t.recordId, item)
  } finally {
    if (item.credits !== undefined) {
      try {
        await saveHistoryCost(owner, t.id, t.recordId, item.credits)
        await trySettlement(owner, t.id)
      } catch (error: unknown) {
        console.warn("[media] history accounting deferred", {
          id: t.id,
          reason: error instanceof Error ? error.name : "unknown",
        })
      }
    }
  }
  if (failure) {
    return { ...update, status: "failed", error: failure, file: undefined }
  }
  if (!item.file_url || !validFile(item.file_url) || !item.mime) return update
  return { ...update, status: "preparing", file: item.file_url, error: undefined }
}

export async function checkTask(owner: string, id: string) {
  // One short lease covers the network timeout. Other tabs only read the cached state.
  const lookup = await atomic(owner, id, (account, now) => {
    const t = getTask(account, id)
    if (t.status === "creating" && now - t.requestedAt >= 35_000) t.status = "reconciling"
    if (!pending(t, now) || t.status === "creating" || t.nextCheck > now) {
      return { response: { task: view(t, now), quota: quota(account, now) } }
    }
    // A negative probe carries no failure reason. Check the exact history
    // at most every 30 s, sharing the lease with concurrent tabs.
    // An unfinished scan resumes at the probe retry deadline. Waiting for
    // the ordinary 30s interval could let a positive probe skip a veto.
    const continuing = (t.historyPage ?? 1) > 1
    const historyDue =
      t.status === "preparing" && (continuing || now >= (t.nextHistory ?? t.createdAt + 30000))
    if (historyDue) t.nextHistory = now + 30000
    t.nextCheck = now + (t.status === "reconciling" || historyDue ? 32000 : 10000)
    return { work: t, historyDue, continuing }
  })
  if (lookup.response) {
    const { task } = lookup.response
    if (["ready", "failed", "expired"].includes(task.status))
      await trySettlement(owner, task.downloadId)
    return lookup.response
  }
  const original = lookup.work
  let update: Update = {}
  let ready = false
  let retry = 0
  try {
    if (original.status === "reconciling") {
      // A successful receipt can survive a failed user-ledger write. Only use
      // the owner-scoped receipt and the exact provider record it identifies.
      const receipt = original.recordId ? null : await readReceipt(owner, original.id)
      const source = receipt ? { ...original, ...receipt } : original
      if (source.recordId) {
        update = { ...receipt, ...(await reconcile(owner, source)) }
      }
    } else if (original.recordId) {
      // With no fee, check for a definitive failure independently of the
      // probe. Missing history or accounting outages cannot veto a valid URL.
      const checkFirst = lookup.historyDue && (original.cost === undefined || lookup.continuing)
      if (checkFirst) {
        try {
          update = await reconcile(owner, original)
        } catch (error: unknown) {
          if (
            lookup.continuing ||
            (error instanceof MediaError && ["service", "conflict"].includes(error.code))
          )
            throw error
          console.warn(
            "[media] history unavailable",
            error instanceof Error ? error.name : "unknown"
          )
        }
      }
      if (update.status !== "failed") {
        await rateLimit("free", 500)
        try {
          const available = await probe(original.recordId)
          // Only a full batch with more pages outstanding delays delivery.
          ready = available && (update.historyPage ?? 1) === 1
        } catch (error: unknown) {
          if (!lookup.historyDue || (error instanceof MediaError && error.retryAfterMs)) throw error
          console.warn(
            "[media] probe unavailable, checking record",
            error instanceof Error ? error.name : "unknown"
          )
        }
        if (!ready && lookup.historyDue && !checkFirst) update = await reconcile(owner, original)
      }
    }
  } catch (error: unknown) {
    const reason = error instanceof MediaError ? error : new MediaError("retry", 502)
    retry = reason.retryAfterMs || 3000
    // A throttled probe does not invalidate the completed history scan.
    update = { ...update, error: reason.code }
    console.warn("[media] task check deferred", reason.code)
  }
  return atomic(owner, id, (account, now) => {
    const t = getTask(account, id)
    if (pending(t, now) && t.nextCheck === original.nextCheck && t.status === original.status) {
      delete t.error
      Object.assign(t, update)
      t.nextCheck =
        now + Math.max(retry, t.status === "reconciling" ? 15000 : pollingDelay(now - t.createdAt))
      if (ready) confirmReady(account, t, now)
    }
    return { task: view(t, now), quota: quota(account, now) }
  })
}

export async function readQuota(owner: string) {
  const account = await readAccount(owner)
  const now = account.now
  const tasks = account.tasks.filter((t) => active(t, now)).map((t) => view(t, now))
  return { quota: quota(account, now), tasks }
}

export async function restore(owner: string, id: string) {
  const account = await readAccount(owner, id)
  const t = getTask(account, id)
  const now = account.now
  return { task: view(t, now), quota: quota(account, now), media: t.media }
}

export async function getFile(owner: string, id: string) {
  const account = await readAccount(owner, id)
  const t = getTask(account, id)
  if (!active(t, account.now)) throw new MediaError("expired", 410)
  if (t.status !== "ready" || !t.file) throw new MediaError("pending", 409)
  return { url: t.file, expiresAt: t.expiresAt }
}
