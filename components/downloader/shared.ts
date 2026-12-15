import { MediaError, type Failure } from "@/lib/media/errors"
import { readResponse } from "./responses"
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

// The session tag belongs to this tab. Never adopt a new identity from a
// response to an old tab's request, even if the site's cookie has changed.
export function createMediaClient() {
  let sessionTag: string | undefined

  function loadQuota(signal?: AbortSignal) {
    const load = (existingOnly = false) => {
      signal?.throwIfAborted()
      return request<Snapshot>("quota", { existingOnly, signal })
    }
    if (sessionTag) return load()
    if (navigator.locks) return navigator.locks.request("media-bootstrap", () => load())
    return bootstrapWithoutLocks(load, signal)
  }

  async function request<T>(
    path: string,
    {
      body,
      signal,
      existingOnly = false,
      expectedTag,
    }: { body?: object; signal?: AbortSignal; existingOnly?: boolean; expectedTag?: string } = {}
  ): Promise<T> {
    if (path === "downloads" && !sessionTag) throw new MediaError("conflict", 409)
    const headers = new Headers()
    const tagBeforeRequest = expectedTag ?? sessionTag
    if (tagBeforeRequest) headers.set("x-media-session", tagBeforeRequest)
    if (existingOnly) headers.set("x-media-existing", "1")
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
    const data: unknown = await response.json()
    signal?.throwIfAborted()
    const result = readResponse(path, response, data)
    if (path === "quota") {
      const tag = response.headers.get("x-media-session")
      if (!tag || !/^[a-f0-9]{64}$/.test(tag)) throw new MediaError("invalid_response", 502)
      if (sessionTag && tag !== sessionTag) throw new MediaError("conflict", 409)
      if (expectedTag && tag !== expectedTag) throw new MediaError("conflict", 409)
      // Verify the final HttpOnly cookie before publishing the tag or allowing
      // a paid request. The confirmation GET cannot mint another identity.
      if (response.headers.get("x-media-created") === "1") {
        if (existingOnly) throw new MediaError("conflict", 409)
        return request<T>("quota", { existingOnly: true, expectedTag: tag, signal })
      }
      sessionTag = tag
    }
    return result as T
  }
  return { loadQuota, request }
}

export const { loadQuota, request } = createMediaClient()

// A localStorage read followed by setItem lets a suspended tab overwrite an
// active owner. IndexedDB serializes read + write for this store across tabs.
// The lease contains no credentials, and no transaction spans a network call.
function openBootstrapStore() {
  return new Promise<IDBDatabase>((resolve, reject) => {
    const request = window.indexedDB.open("media-bootstrap", 1)
    request.onupgradeneeded = () => request.result.createObjectStore("leases")
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

function changeLease(db: IDBDatabase, id: string, expiresAt: number, release = false) {
  return new Promise<boolean>((resolve, reject) => {
    const tx = db.transaction("leases", "readwrite")
    const store = tx.objectStore("leases")
    let acquired = false
    tx.onabort = () => reject(tx.error)
    tx.oncomplete = () => resolve(acquired)
    const read = store.get("quota")
    read.onsuccess = () => {
      try {
        const current = read.result
        if (release) {
          if (current?.id === id) store.delete("quota")
        } else if (!current || current.expiresAt <= Date.now()) {
          store.put({ id, expiresAt }, "quota")
          acquired = true
        }
      } catch (error: unknown) {
        reject(error)
      }
    }
  })
}

async function bootstrapWithoutLocks(
  load: (existingOnly: boolean) => Promise<Snapshot>,
  signal?: AbortSignal
) {
  const id = crypto.randomUUID()
  const deadline = Date.now() + 36000
  let db: IDBDatabase | undefined
  try {
    while (Date.now() < deadline) {
      signal?.throwIfAborted()
      const expiresAt = Date.now() + 36000
      try {
        db ??= await openBootstrapStore()
        if (!(await changeLease(db, id, expiresAt))) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          continue
        }
      } catch (error: unknown) {
        // In a restricted browser accept an already signed cookie only.
        console.warn(
          "[media] bootstrap storage unavailable",
          error instanceof Error ? error.name : "unknown"
        )
        return load(true)
      }
      try {
        // A background tab may resume after another tab obtained the lease.
        // A cookie-setting request needs its entire timeout within our term.
        return await load(expiresAt - Date.now() <= 35000)
      } finally {
        try {
          await changeLease(db, id, 0, true)
        } catch (error: unknown) {
          console.warn(
            "[media] lease cleanup failed",
            error instanceof Error ? error.name : "unknown"
          )
        }
      }
    }
    throw new MediaError("timeout", 503)
  } finally {
    db?.close()
  }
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
