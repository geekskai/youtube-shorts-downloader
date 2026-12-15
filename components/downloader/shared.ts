import { MediaError, isFailure, type Failure } from "@/lib/media/errors"
import type { Quota, TaskView } from "@/lib/media/task"

export function formatBytes(bytes: number) {
  if (bytes < 1024) return bytes + " B"
  if (bytes < 1048576) return (bytes / 1024).toFixed(1) + " KB"
  return (bytes / 1048576).toFixed(1) + " MB"
}

export function clock(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, "0")).join(":")
}

type Stage = "quota" | "parse" | "create" | "restore" | "status" | "file"

function classify(error: unknown): Failure {
  if (error instanceof MediaError) return error.code
  if (error instanceof SyntaxError) return "invalid_response"
  if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))
    return "timeout"
  if (navigator.onLine === false) return "offline"
  return "service"
}

// Only log our operation and category: fetch errors can include signed URLs.
export function errorCode(error: unknown, stage: Stage): Failure {
  const code = classify(error)
  console.warn("[media] request failed", {
    stage,
    code,
    status: error instanceof MediaError ? error.status : undefined,
  })
  return code
}

export type Snapshot = { quota: Quota; tasks: TaskView[] }
let sessionTag: string | undefined

// Serialize the cookie-setting response across same-origin tabs. Once the
// tab has a tag, the server rejects a different identity before any mutation.
export function loadQuota() {
  const load = () => request<Snapshot>("quota")
  if (sessionTag) return load()
  if (navigator.locks) return navigator.locks.request("media-bootstrap", load)
  return bootstrapWithoutLocks(load)
}

// Older browsers can coordinate through a short-lived storage lease. The
// shared value contains no credential. Recheck ownership before the fetch,
// and allow a crashed tab's lease to expire after the request timeout.
async function bootstrapWithoutLocks(load: () => Promise<Snapshot>) {
  const key = "media-bootstrap"
  const wait = () => new Promise((resolve) => setTimeout(resolve, 50))
  let storage: Storage
  try {
    if (typeof window === "undefined" || !window.localStorage) return load()
    storage = window.localStorage
  } catch (error: unknown) {
    console.warn(
      "[media] bootstrap storage unavailable",
      error instanceof Error ? error.name : "unknown"
    )
    return load()
  }
  const until = Date.now() + 36000
  while (Date.now() < until) {
    const previous = storage.getItem(key)
    if (!previous || Number(previous.split(":")[0]) <= Date.now()) {
      const lease = Date.now() + 36000 + ":" + crypto.randomUUID()
      storage.setItem(key, lease)
      await wait()
      if (storage.getItem(key) === lease) {
        try {
          return await load()
        } finally {
          if (storage.getItem(key) === lease) storage.removeItem(key)
        }
      }
    }
    await wait()
  }
  throw new MediaError("timeout", 503)
}

export async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const headers = new Headers()
  if (sessionTag) headers.set("x-media-session", sessionTag)
  if (body) headers.set("Content-Type", "application/json")
  let response: Response
  try {
    response = await fetch("/api/media/" + path, {
      method: body ? "POST" : "GET",
      body: body ? JSON.stringify(body) : undefined,
      headers,
      cache: "no-store",
      signal: signal ?? AbortSignal.timeout(35000),
    })
  } catch (error: unknown) {
    // fetch reports network failures as TypeError. Do not label unrelated
    // application exceptions as a disconnected browser.
    if (error instanceof TypeError) throw new MediaError("offline", 503)
    throw error
  }
  const result = await response.json()
  if (!result || typeof result !== "object" || Array.isArray(result))
    throw new MediaError("invalid_response", 502)
  if (!response.ok) {
    if (!isFailure(result.error)) throw new MediaError("invalid_response", 502)
    throw new MediaError(result.error, response.status, result.retryAfterMs)
  }
  const invalid = new MediaError("invalid_response", 502)
  if (
    path === "parse" &&
    (!result.parseId || !Array.isArray(result.videos) || !Array.isArray(result.audios))
  )
    throw invalid
  if (path.endsWith("/file") && typeof result.url !== "string") throw invalid
  if (
    path.startsWith("downloads") &&
    !path.endsWith("/file") &&
    (!result.task?.downloadId || !result.quota)
  )
    throw invalid
  if (path === "quota") {
    if (!result.quota || !Array.isArray(result.tasks)) throw invalid
    const tag = response.headers.get("x-media-session")
    if (tag) sessionTag = tag
  }
  return result
}

export function retryDelay(failures: number) {
  const delays = [0, 3000, 5000, 10000]
  return delays[Math.min(failures, delays.length - 1)]
}

export function downloadLabel(retryIn: number, reusable: boolean, selected: boolean) {
  if (retryIn > 0) return "retryIn"
  if (reusable) return "resume"
  return selected ? "download" : "select"
}

export function shareLabel(file: boolean, transferring: boolean, canShare: boolean) {
  if (file) return "share"
  if (transferring) return "cancel"
  return canShare ? "prepareShare" : "preview"
}

// Only store an opaque handle, never a file URL or the pasted input.
export function savedTask(key: string, id?: string) {
  try {
    if (id === undefined) return sessionStorage.getItem(key)
    if (id) sessionStorage.setItem(key, id)
    else sessionStorage.removeItem(key)
  } catch (error: unknown) {
    console.warn(
      "[media] session recovery unavailable",
      error instanceof Error ? error.name : "unknown"
    )
  }
  return null
}
