import type { Format, ParsedMedia } from "./formats"
import type { Failure } from "./errors"

export const DAILY_LIMIT = 3
export const AUTO_WAIT_MS = 60_000
export const LINK_TTL_MS = 600_000
export type Quota = {
  limit: number
  used: number
  pending: number
  remaining: number
  resetAt: number
}
export type TaskStatus = "creating" | "reconciling" | "preparing" | "ready" | "failed" | "expired"

export type TaskView = {
  downloadId: string
  status: TaskStatus
  createdAt: number
  readyAt?: number
  expiresAt: number
  retryAfterMs: number
  format: Format
  videoId: string
  error?: Failure
}
export type TaskResponse = { task: TaskView; quota: Quota; reused?: boolean; media?: ParsedMedia }

export function pollingDelay(elapsed: number) {
  return elapsed >= 30_000 ? 5000 : 3000
}
