import { MediaError, type Failure } from "@/lib/media/errors"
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

export function errorCode(error: unknown): Failure {
  return error instanceof MediaError ? error.code : "offline"
}

export type Snapshot = { quota: Quota; tasks: TaskView[] }
export async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/media/" + path, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
    headers: body ? { "Content-Type": "application/json" } : undefined,
    cache: "no-store",
    signal: signal ?? AbortSignal.timeout(35000),
  })
  const result = await response.json()
  if (!response.ok)
    throw new MediaError(result.error ?? "service", response.status, result.retryAfterMs)
  return result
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
