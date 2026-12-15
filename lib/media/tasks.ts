import {
  IncompleteRecord,
  createFile,
  probe,
  records,
  validFile,
  matchesFormat,
  type Selection,
} from "./lumox"
import { MediaError, type Failure } from "./errors"
import { tooLarge, type ParsedMedia, type MediaType } from "./formats"
import {
  DAILY_LIMIT,
  LINK_TTL_MS,
  pollingDelay,
  type TaskStatus,
  type TaskView,
  type TaskResponse,
} from "./task"
import {
  atomic,
  readAccount,
  readParse,
  rateLimit,
  reserveBudget,
  settleBudget,
  readReceipt,
  saveReceipt,
  RECEIPT_SECONDS,
  type ProviderReceipt,
} from "./store"

type Task = {
  id: string
  choice: Selection
  media: ParsedMedia
  requestedAt: number
  createdAt: number
  readyAt?: number
  expiresAt: number
  status: TaskStatus
  nextCheck: number
  file?: string
  recordId?: string
  cost?: number
  reported?: number
  budgetKey?: string
  error?: Failure
}

export type Account = {
  tasks: Task[]
  used: Record<string, number>
  requests?: Record<string, { taskId: string; until: number }>
}
const day = (time: number) => new Date(time).toISOString().slice(0, 10)
const active = (t: Task, now: number) => t.status !== "failed" && t.expiresAt > now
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

// Pure transition, safe to repeat under optimistic concurrency. Never make a billable call here.
export function reserve(
  account: Account,
  choice: Selection,
  media: ParsedMedia,
  id: string,
  now: number
) {
  // Map both the first request and every reuse to the original task in the
  // same CAS. A forgotten file must return 410, never authorize a second POST.
  const requests = (account.requests ??= {})
  const existing = requests[id] ? getTask(account, id) : account.tasks.find((t) => t.id === id)
  function remember(taskId: string) {
    requests[id] ??= { taskId, until: now + RECEIPT_SECONDS * 1000 }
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
  const reserved = await atomic(owner, (account, now) =>
    reserve(account, choice, media, input.requestId, now)
  )
  if (reserved.reused) return reserved

  // Only the winner of the reservation may contact the provider. Keep all POSTs outside CAS retries.
  let budgetKey: string | undefined
  let result: Awaited<ReturnType<typeof createFile>>
  try {
    await rateLimit("create", 20)
    budgetKey = await reserveBudget()
    result = await createFile(choice)
  } catch (error: unknown) {
    if (error instanceof IncompleteRecord && budgetKey) {
      return persistCreation(owner, input.requestId, {
        recordId: error.recordId,
        cost: error.cost,
        reported: error.reported,
        budgetKey,
      })
    }
    const reason = error instanceof MediaError ? error : new MediaError("unknown", 502)
    const unknown = reason.code === "unknown"
    const state = await atomic(owner, (account, now) => {
      const t = getTask(account, input.requestId)
      t.status = unknown ? "reconciling" : "failed"
      t.error = reason.code
      t.nextCheck = now + 5000
      t.budgetKey = budgetKey
      return { task: view(t, now), quota: quota(account, now), reused: false }
    })
    if (unknown) {
      console.warn("[media] creation awaits reconciliation")
      return state
    }
    if (budgetKey) await settleBudget(budgetKey, owner, input.requestId, 0)
    throw error
  }
  const { url, ...proof } = result
  return persistCreation(owner, input.requestId, { ...proof, budgetKey }, url)
}

// Only the storage steps may retry. Write a compact recovery receipt first,
// then publish the file and settle the original reservation independently.
async function persistCreation(owner: string, id: string, receipt: ProviderReceipt, url?: string) {
  const acceptedAt = Date.now()
  let saved = false
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await saveReceipt(owner, id, receipt)
      saved = true
      break
    } catch (error: unknown) {
      console.warn("[media] receipt write failed", {
        attempt,
        reason: error instanceof Error ? error.name : "unknown",
      })
    }
  }
  let state: TaskResponse | undefined
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      state = await atomic(owner, (account, now) => {
        const t = getTask(account, id)
        // An earlier write may have succeeded despite a lost Redis reply. Never
        // roll an already probed task back to preparing or extend its lifetime.
        if (pending(t, now) && !t.recordId) {
          Object.assign(t, receipt)
          t.file = url
          t.status = url ? "preparing" : "reconciling"
          t.createdAt = acceptedAt
          t.nextCheck = url ? 0 : now + 5000
        }
        return { task: view(t, now), quota: quota(account, now), reused: false }
      })
      break
    } catch (error: unknown) {
      console.warn("[media] charged task write failed", {
        attempt,
        reason: error instanceof Error ? error.name : "unknown",
      })
    }
  }
  if (!saved && !state) {
    console.error("[media] manual recovery required", {
      id,
      recordId: receipt.recordId,
      cost: receipt.cost,
    })
    throw new MediaError("unknown", 502)
  }
  if (receipt.cost !== undefined) await settleBudget(receipt.budgetKey, owner, id, receipt.cost)
  if (!state) throw new MediaError("unknown", 502)
  return state
}

type Update = Partial<
  Pick<Task, "status" | "recordId" | "file" | "cost" | "reported" | "budgetKey" | "error">
>

// Records belong to a shared Lumox account. Neither timestamp nor video alone proves ownership.
async function reconcile(t: Task): Promise<Update> {
  if (!t.recordId) return {}
  const list = await records(t.choice.videoId)
  const item = list.find(
    (r) =>
      r.id === t.recordId &&
      r.resource_type === t.choice.type &&
      r.quality_id === t.choice.format.id
  )
  if (!item) return {}
  const cost = t.cost ?? item.credits ?? undefined
  if (item.status === 2) return { status: "failed", error: "retry", cost: cost ?? 0 }
  if (item.status !== 1) return {}
  if (item.mime && !matchesFormat(item.mime, t.choice.format)) {
    // History confirms an unusable file. Release the user's hold, but keep
    // the provider charge for loss accounting and never expose the wrong URL.
    console.warn("[media] unusable paid format", { recordId: t.recordId, cost })
    return { status: "failed", error: "invalid_format", cost }
  }
  if (!item.file_url || !validFile(item.file_url) || !item.mime) return { cost }
  return { status: "preparing", file: item.file_url, cost, error: undefined }
}

export async function checkTask(owner: string, id: string) {
  // One short lease covers the network timeout. Other tabs only read the cached state.
  const lookup = await atomic(owner, (account, now) => {
    const t = getTask(account, id)
    if (t.status === "creating" && now - t.requestedAt >= 35_000) t.status = "reconciling"
    if (!pending(t, now) || t.status === "creating" || t.nextCheck > now) {
      return { response: { task: view(t, now), quota: quota(account, now) } }
    }
    t.nextCheck = now + (t.status === "reconciling" ? 32000 : 10000)
    return { work: t }
  })
  if (lookup.response) return lookup.response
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
        await rateLimit("free", 500)
        update = { ...receipt, ...(await reconcile(source)) }
        if (source.budgetKey && update.cost !== undefined) {
          await settleBudget(source.budgetKey, owner, original.id, update.cost)
        }
      }
    } else if (original.recordId) {
      await rateLimit("free", 500)
      ready = await probe(original.recordId)
    }
  } catch (error: unknown) {
    const reason = error instanceof MediaError ? error : new MediaError("retry", 502)
    retry = reason.retryAfterMs || 3000
    update.error = reason.code
    console.warn("[media] task check deferred", reason.code)
  }
  return atomic(owner, (account, now) => {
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
  // Refreshing at expiry also clears stale links and records unresolved provider spend.
  return atomic(owner, (account, now) => {
    const tasks = account.tasks.filter((t) => active(t, now)).map((t) => view(t, now))
    return { quota: quota(account, now), tasks }
  })
}

export async function restore(owner: string, id: string) {
  const account = await readAccount(owner)
  const t = getTask(account, id)
  const now = Date.now()
  return { task: view(t, now), quota: quota(account, now), media: t.media }
}

export async function getFile(owner: string, id: string) {
  const account = await readAccount(owner)
  const t = getTask(account, id)
  if (!active(t, Date.now())) throw new MediaError("expired", 410)
  if (t.status !== "ready" || !t.file) throw new MediaError("pending", 409)
  return { url: t.file, expiresAt: t.expiresAt }
}
