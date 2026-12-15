import { randomUUID } from "node:crypto"
import { MediaError } from "./errors"
import { type ParsedMedia } from "./formats"
import { LINK_TTL_MS } from "./task"
import type { Account } from "./tasks"

// Upstash REST keeps separate Next.js workers on the same quota ledger. Never fall back to
// per-process counters on an outage: that would allow duplicate charges on a second worker.
async function command<T>(...args: (string | number)[]): Promise<T> {
  const url = process.env.UPSTASH_REDIS_REST_URL
  const token = process.env.UPSTASH_REDIS_REST_TOKEN
  if (!url || !token || (!url.startsWith("https://") && !/^http:\/\/127\.0\.0\.1:\d+$/.test(url))) {
    throw new MediaError("service", 503)
  }
  try {
    const result = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      signal: AbortSignal.timeout(4500),
      redirect: "error",
      cache: "no-store",
      body: JSON.stringify(args),
    })
    const data = await result.json()
    if (!result.ok || data?.error || !Object.hasOwn(data, "result"))
      throw new Error("Redis returned an invalid response")
    return data.result as T
  } catch (error: unknown) {
    console.error(
      "[media] quota storage unavailable",
      error instanceof Error ? error.name : "unknown"
    )
    throw new MediaError("service", 503)
  }
}

type Parse = { media: ParsedMedia; url: string }
export async function saveParse(owner: string, parsed: Parse) {
  await command(
    "SET",
    "media:parse:" + owner + ":" + parsed.media.parseId,
    JSON.stringify(parsed),
    "EX",
    1800
  )
}

export async function readParse(owner: string, id: string): Promise<Parse> {
  const raw = await command<string | null>("GET", "media:parse:" + owner + ":" + id)
  if (!raw) throw new MediaError("expired", 410)
  return JSON.parse(raw)
}

// Keep compact request mappings for the same 48 hours as the settlement
// keys. Never retain a signed URL or a full media snapshot just for replay.
export const RECEIPT_SECONDS = 48 * 60 * 60

export type ProviderReceipt = {
  recordId: string
  cost?: number
  reported?: number
  budgetKey: string
}

// If the account CAS fails after a paid POST, a separate key lets a later
// status check recover by exact record ID without storing the signed URL.
export async function saveReceipt(owner: string, id: string, receipt: ProviderReceipt) {
  await command(
    "SET",
    "media:receipt:" + owner + ":" + id,
    JSON.stringify(receipt),
    "EX",
    RECEIPT_SECONDS
  )
}

export async function readReceipt(owner: string, id: string): Promise<ProviderReceipt | null> {
  const raw = await command<string | null>("GET", "media:receipt:" + owner + ":" + id)
  return raw ? JSON.parse(raw) : null
}

function prune(account: Account, now: number) {
  for (const t of account.tasks) {
    if (t.expiresAt > now || t.status === "expired") continue
    if (t.status !== "ready" && t.status !== "failed")
      console.warn("[media] expired without readiness", { cost: t.cost })
    t.status = "expired"
    delete t.file
  }
  account.tasks = account.tasks.filter((t) => now < t.expiresAt + LINK_TTL_MS)
  if (account.requests) {
    for (const [id, receipt] of Object.entries(account.requests)) {
      if (receipt.until <= now) delete account.requests[id]
    }
  }
  for (const key of Object.keys(account.used))
    if (key < new Date(now - 86400000).toISOString().slice(0, 10)) delete account.used[key]
}

const compareAndSet = `
local previous = redis.call('GET',KEYS[1]) or ''
if previous ~= ARGV[1] then return 0 end
redis.call('SET',KEYS[1],ARGV[2],'EX',${RECEIPT_SECONDS})
return 1`

function decode(value: string | null): Account {
  return value ? JSON.parse(value) : { tasks: [], used: {} }
}
export async function readAccount(owner: string) {
  return decode(await command<string | null>("GET", "media:user:" + owner))
}

// Callbacks must be synchronous and free of remote side effects. On contention, repeat
// the state transition with the latest ledger, never the billable network operation.
export async function atomic<T>(
  owner: string,
  apply: (account: Account, now: number) => T
): Promise<T> {
  const key = "media:user:" + owner
  for (let attempt = 0; attempt < 10; attempt++) {
    const previous = await command<string | null>("GET", key)
    const account = decode(previous)
    const now = Date.now()
    prune(account, now)
    const result = apply(account, now)
    const next = JSON.stringify(account)
    if (
      (previous === null && !account.tasks.length && !Object.keys(account.used).length) ||
      previous === next ||
      (await command<number>("EVAL", compareAndSet, 1, key, previous ?? "", next)) === 1
    )
      return result
  }
  throw new MediaError("busy", 429, 3000)
}

const rollingWindow = `
local now=tonumber(ARGV[1])
redis.call('ZREMRANGEBYSCORE',KEYS[1],'-inf',now-60000)
if redis.call('ZCARD',KEYS[1]) >= tonumber(ARGV[2]) then
  local oldest=redis.call('ZRANGE',KEYS[1],0,0,'WITHSCORES')
  return tonumber(oldest[2])+60000-now
end
redis.call('ZADD',KEYS[1],now,ARGV[3])
redis.call('EXPIRE',KEYS[1],61)
return 0`

export async function rateLimit(group: string, max: number) {
  const delay = await command<number>(
    "EVAL",
    rollingWindow,
    1,
    "media:rate:" + group,
    Date.now(),
    max,
    randomUUID()
  )
  if (delay > 0) throw new MediaError("busy", 429, delay)
}

const MAX_CREATE_COST = 10
const allocate = `
local budget=tonumber(ARGV[1])
local amount=tonumber(ARGV[2])
local spent=tonumber(redis.call('GET',KEYS[1]) or '0')
if spent+amount>budget then return 0 end
redis.call('INCRBY',KEYS[1],amount)
redis.call('EXPIRE',KEYS[1],${RECEIPT_SECONDS})
return 1`

// Configure an explicit credit ceiling before enabling paid tasks. A timeout retains its
// allocation until reconciliation to avoid overspending the shared provider balance.
export async function reserveBudget() {
  const budget = Number(process.env.LUMOX_DAILY_CREDITS)
  if (!Number.isSafeInteger(budget) || budget < MAX_CREATE_COST)
    throw new MediaError("service", 503)
  // Keep the budget and settlement keys in one Redis Cluster slot.
  const key = "media:credits:{" + new Date().toISOString().slice(0, 10) + "}"
  if (!(await command("EVAL", allocate, 1, key, budget, MAX_CREATE_COST))) {
    console.warn("[media] daily Lumox budget reached")
    throw new MediaError("service", 503)
  }
  return key
}

// The provider may discount individual tasks. Reconcile once per original request,
// including after a records lookup. A timeout must never refund the same credits twice.
const settle = `
if redis.call('EXISTS',KEYS[1]) == 0 then return 0 end
if not redis.call('SET',KEYS[2],ARGV[1],'EX',${RECEIPT_SECONDS},'NX') then return 0 end
return redis.call('INCRBY',KEYS[1],tonumber(ARGV[1])-tonumber(ARGV[2]))`

export async function settleBudget(key: string, owner: string, id: string, cost: number) {
  if (!Number.isSafeInteger(cost) || cost < 0) {
    console.warn("[media] invalid provider cost, retaining reservation")
    return
  }
  if (cost > MAX_CREATE_COST) console.error("[media] provider price exceeded reservation", { cost })
  // SET NX in the Lua script makes repeating a lost reply safe, including
  // full-price charges. A settlement failure must not invalidate the file.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await command("EVAL", settle, 2, key, key + ":" + owner + ":" + id, cost, MAX_CREATE_COST)
      return
    } catch (error: unknown) {
      console.warn("[media] settlement write failed", {
        attempt,
        cost,
        reason: error instanceof Error ? error.name : "unknown",
      })
      if (attempt === 3) console.error("[media] manual budget reconciliation needed", { id, cost })
    }
  }
}
