import { z } from "zod"
import { isFailure, MediaError, type Failure } from "@/lib/media/errors"
import { extensions } from "@/lib/media/formats"

const count = z.number().int().safe().nonnegative()
const time = count.positive().max(8640000000000000)
const videoId = z.string().regex(/^[\w-]{11}$/)
const text = z.string().trim().min(1)
const format = z
  .object({
    id: text.max(128),
    type: z.enum(["audio", "video"]),
    mime: text,
    extension: text,
    quality: text,
    bitrate: z.number().finite().nonnegative().nullable(),
    size: z.number().finite().nonnegative().nullable(),
    hasAudio: z.boolean().nullable(),
  })
  .refine((f) => f.mime.startsWith(f.type + "/") && extensions[f.mime] === f.extension)

const media = z.object({
  parseId: z.string().uuid(),
  videoId,
  kind: z.enum(["short", "video"]),
  title: z.string(),
  author: z.string(),
  thumbnail: z.string(),
  durationSeconds: z.number().finite().positive().nullable(),
  isLive: z.boolean(),
  videos: z.array(format.refine((f) => f.type === "video")),
  audios: z.array(format.refine((f) => f.type === "audio")),
})

// After login, merged historical usage can exceed the daily limit. In that
// case the server must report zero remaining without losing that history.
const quota = z
  .object({
    limit: count,
    used: count,
    pending: count,
    remaining: count,
    // The quota refresh timer adds 100 ms. A stale timestamp or a delay
    // overflowing the browser's signed 32-bit timer would loop on /quota.
    resetAt: time.refine((resetAt) => {
      const delay = resetAt - Date.now()
      return delay > 0 && delay + 100 < 2 ** 31
    }),
  })
  .refine((q) => q.remaining === Math.max(0, q.limit - q.used - q.pending))

const task = z
  .object({
    downloadId: z.string().uuid(),
    videoId,
    format,
    status: z.enum(["creating", "preparing", "reconciling", "ready", "failed", "expired"]),
    createdAt: time,
    expiresAt: time,
    readyAt: time.optional(),
    retryAfterMs: count,
    error: z.custom<Failure>(isFailure).optional(),
  })
  .refine(
    (t) =>
      t.expiresAt > t.createdAt &&
      (t.readyAt === undefined || (t.readyAt >= t.createdAt && t.readyAt < t.expiresAt))
  )

const snapshot = z.object({ quota, tasks: z.array(task) })
const status = z.object({ task, quota, reused: z.boolean().optional() })
const restore = status.extend({ media }).refine((r) => r.media.videoId === r.task.videoId)
const file = z.object({
  url: text.url().pipe(
    z.string().refine((value) => {
      const url = new URL(value)
      return url.protocol === "https:" && !url.username && !url.password
    })
  ),
  expiresAt: time,
})
const failure = z.object({ error: z.custom<Failure>(isFailure), retryAfterMs: count.optional() })

// Only validated fields reach React. Never include a raw response, signed URL
// or Zod issue payload in an error shown to the user or sent to analytics.
export function readResponse(path: string, response: Response, data: unknown) {
  const invalid = new MediaError("invalid_response", 502)
  if (!response.ok) {
    const parsed = failure.safeParse(data)
    if (!parsed.success) throw invalid
    throw new MediaError(parsed.data.error, response.status, parsed.data.retryAfterMs)
  }
  if (path.endsWith("/file")) {
    const parsed = file.safeParse(data)
    if (!parsed.success) throw invalid
    if (parsed.data.expiresAt <= Date.now()) throw new MediaError("expired", 410)
    return parsed.data
  }
  function schema() {
    if (path === "quota") return snapshot
    if (path === "parse") return media
    if (path.endsWith("?restore=1")) return restore
    return status
  }
  const parsed = schema().safeParse(data)
  if (!parsed.success) throw invalid
  return parsed.data
}
