"use client"
import { track } from "@/components/downloader/events"
import { useCallback, useEffect, useRef, useState } from "react"
import { useDownloadTask } from "./useDownloadTask"
import { errorCode, request, savedTask, loadQuota } from "@/components/downloader/shared"
import {
  canonicalUrl,
  preferredFormat,
  type MediaType,
  type Entry,
  type ParsedMedia,
  type Format,
} from "@/lib/media/formats"
import type { TaskResponse, Quota, TaskView } from "@/lib/media/task"
import { MediaError, type Failure } from "@/lib/media/errors"

// The quota snapshot lists canonical IDs only. A tab can still hold an
// alias if the response to its creation request was lost before the first GET.
async function readSavedTask(id: string, incoming: string | null) {
  let restored: TaskResponse
  try {
    restored = await request<TaskResponse>("downloads/" + encodeURIComponent(id) + "?restore=1")
  } catch (error: unknown) {
    if (!(error instanceof MediaError && error.code === "expired")) throw error
    errorCode(error, "restore")
    return
  }
  const { task, media, quota } = restored
  if (
    !media ||
    task.status === "expired" ||
    task.status === "failed" ||
    task.expiresAt <= Date.now()
  )
    return
  if (incoming && task.videoId !== canonicalUrl(incoming)?.videoId) return
  return { task, media, quota }
}

export function useMediaDownloader(entry: Entry) {
  const initialType = entry === "mp3" || entry === "audio" ? "audio" : "video"
  const storageKey = "active-media-" + entry
  const [quota, setQuota] = useState<Quota>()
  const [known, setKnown] = useState<TaskView[]>([])
  const [url, setUrl] = useState("")
  const [media, setMedia] = useState<ParsedMedia>()
  const [type, setType] = useState<MediaType>(initialType)
  const [format, updateFormat] = useState<Format>()
  const [parseStarted, setParseStarted] = useState(0)
  const [failure, setFailure] = useState<Failure>()
  // A successful quota refresh after reconnect cannot resolve a lost task.
  // Keep its retry action until the user retries or changes the input.
  const [restoreFailure, setRestoreFailure] = useState<Failure>()
  const [lockedUntil, setLockedUntil] = useState(0)
  const [parseRetryIn, setParseRetryIn] = useState(0)
  const [initialized, setInitialized] = useState(false)
  const [activated, setActivated] = useState(false)
  // A user task response supersedes older background reads, including errors.
  const quotaVersion = useRef(0)
  // A late quota snapshot may still list a file already rejected with 410.
  // Download IDs are never recycled, even when a format is regenerated.
  const invalidIds = useRef(new Set<string>())
  const invalidate = useCallback((id: string) => {
    invalidIds.current.add(id)
    setKnown((items) => items.filter((item) => item.downloadId !== id))
  }, [])
  const renewal = useRef<AbortController | null>(null)
  function setFormat(next: Format | undefined) {
    renewal.current?.abort()
    updateFormat(next)
  }
  const parsing = useRef<AbortController | null>(null)
  // A successful status response also restores the quota after a lost POST.
  // Do not leave the disconnected banner covering a task that is already active again.
  const updateTaskQuota = useCallback((value: Quota) => {
    quotaVersion.current++
    setQuota(value)
    setFailure((previous) =>
      previous && ["offline", "timeout", "invalid_response"].includes(previous)
        ? undefined
        : previous
    )
  }, [])
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const version = ++quotaVersion.current
      try {
        const snapshot = await loadQuota(signal)
        if (version !== quotaVersion.current) return
        updateTaskQuota(snapshot.quota)
        const tasks = snapshot.tasks.filter((t) => !invalidIds.current.has(t.downloadId))
        setKnown(tasks)
        return { quota: snapshot.quota, tasks }
      } catch (error: unknown) {
        if (version !== quotaVersion.current || signal?.aborted) {
          errorCode(error, "quota")
          return
        }
        // A stale balance or a previous identity must not authorize a new task.
        setQuota(undefined)
        setKnown([])
        throw error
      }
    },
    [updateTaskQuota]
  )

  // Order reads when issued, not when they return. A late status/creation
  // response may advance its own task but must not restore an older balance.
  const beginQuotaRead = useCallback(() => {
    const version = ++quotaVersion.current
    return async (value: Quota, status: TaskView["status"]) => {
      if (version === quotaVersion.current) {
        updateTaskQuota(value)
      } else if (status === "failed" || status === "ready" || status === "expired") {
        // A newer GET may have read the hold while this probe was still in flight.
        // Terminal tasks stop polling, so read once more after their commit.
        await refresh().catch((error: unknown) => setFailure(errorCode(error, "quota")))
      }
    }
  }, [refresh, updateTaskQuota])
  const job = useDownloadTask(storageKey, beginQuotaRead, invalidate)
  const { show, clear } = job

  function selectType(value: MediaType, source = media) {
    setType(value)
    setFailure(undefined)
    const items = value === "audio" ? source?.audios : source?.videos
    setFormat(
      preferredFormat(entry, value, items ?? [], window.matchMedia("(max-width: 767px)").matches)
    )
  }
  function reset(input: string) {
    parsing.current?.abort()
    parsing.current = null
    setParseStarted(0)
    setUrl(input)
    setMedia(undefined)
    setFormat(undefined)
    setFailure(undefined)
    setRestoreFailure(undefined)
    clear()
  }

  async function parse(value: string, hasQuota = false) {
    if (Date.now() < lockedUntil) return
    reset(value)
    if (!canonicalUrl(value)) {
      setFailure("invalid_url")
      return
    }
    setActivated(true)
    const controller = new AbortController()
    parsing.current = controller
    const started = Date.now()
    track("media_parse_start")
    setParseStarted(started)
    // One deadline covers lock acquisition, identity confirmation and
    // parsing. A blocked browser API may not honor abort until it wakes.
    const timer = setTimeout(() => controller.abort(), 30000)
    const aborted = new Promise<never>((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(new MediaError("timeout", 408)), {
        once: true,
      })
    })
    try {
      if (!quota && !hasQuota) await Promise.race([refresh(controller.signal), aborted])
      if (parsing.current !== controller || controller.signal.aborted) return
      const parsed = await Promise.race([
        request<ParsedMedia>("parse", {
          body: { url: value },
          signal: controller.signal,
        }),
        aborted,
      ])
      if (parsing.current !== controller) return
      track("media_parse_success", { elapsedMs: Date.now() - started })
      setMedia(parsed)
      selectType(initialType, parsed)
    } catch (error: unknown) {
      const code = errorCode(error, "parse")
      if (parsing.current !== controller) return
      track("media_parse_failed", { reason: code })
      setFailure(code)
      if (error instanceof MediaError && error.retryAfterMs)
        setLockedUntil(Date.now() + error.retryAfterMs)
    } finally {
      clearTimeout(timer)
      if (parsing.current === controller) {
        parsing.current = null
        setParseStarted(0)
      }
    }
  }

  // Keep the saved ID on transport errors. Only a definitive response can
  // replace or discard it. Reading a task never submits a paid request.
  const bootstrap = useRef({ parse, show })
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    quotaVersion.current++
    let disposed = false
    async function init() {
      const incoming = new URLSearchParams(window.location.search).get("url")
      const saved = savedTask(storageKey)
      try {
        // Ordinary SEO visits have no owner or ledger until the first valid
        // input. A saved task counts as an explicit recovery request.
        if (!saved) {
          if (incoming) await bootstrap.current.parse(incoming)
          else if (attempt > 0) await refresh()
          return
        }
        setActivated(true)
        const version = ++quotaVersion.current
        const snapshot = await loadQuota()
        if (disposed) return
        if (version === quotaVersion.current) {
          setQuota(snapshot.quota)
          setKnown(snapshot.tasks)
        }
        const restored = await readSavedTask(saved, incoming)
        if (disposed) return
        if (restored) {
          const item = restored.task
          setMedia(restored.media)
          setType(item.format.type)
          setFormat(item.format)
          const prefix = restored.media.kind === "short" ? "shorts/" : "watch?v="
          setUrl(incoming ?? "https://www.youtube.com/" + prefix + item.videoId)
          if (version === quotaVersion.current) setQuota(restored.quota)
          track("download_task_reused", { type: item.format.type, format: item.format.extension })
          bootstrap.current.show(item)
          return
        }
        savedTask(storageKey, "")
        if (incoming) await bootstrap.current.parse(incoming, true)
      } catch (error: unknown) {
        const code = errorCode(error, saved ? "restore" : "quota")
        if (disposed) return
        if (saved || incoming) setRestoreFailure(code)
        else setFailure(code)
      } finally {
        if (!disposed) setInitialized(true)
      }
    }
    void init()
    return () => {
      disposed = true
      renewal.current?.abort()
      parsing.current?.abort()
    }
  }, [storageKey, attempt, refresh])

  // Retrying a failed restore keeps its handle. After selection, only reload
  // the allowance so a failed quota refresh cannot discard the user's choice.
  function retryRead() {
    setFailure(undefined)
    setRestoreFailure(undefined)
    // Restart the interrupted parse with its own deadline. A restore must
    // keep the saved ID, and a selected format only needs a fresh allowance.
    if (!media && !restoreFailure && url && canonicalUrl(url)) {
      void parse(url)
      return
    }
    if (media || (url && !restoreFailure)) {
      void refresh().catch((error: unknown) => setFailure(errorCode(error, "quota")))
      return
    }
    setInitialized(false)
    setAttempt((n) => n + 1)
  }

  // Expiration also returns any outstanding holds. Refresh without a visibility change
  // so an open formats panel cannot offer a new charged task as a free resume.
  const resetAt = known.reduce(
    (next, task) => Math.min(next, task.expiresAt),
    quota?.resetAt ?? Infinity
  )
  useEffect(() => {
    if (!initialized || !activated || parseStarted) return
    function sync() {
      if (!document.hidden) void refresh().catch((e: unknown) => setFailure(errorCode(e, "quota")))
    }
    const timer = Number.isFinite(resetAt)
      ? setTimeout(sync, Math.max(1000, resetAt - Date.now() + 100))
      : undefined
    document.addEventListener("visibilitychange", sync)
    window.addEventListener("online", sync)
    return () => {
      clearTimeout(timer)
      document.removeEventListener("visibilitychange", sync)
      window.removeEventListener("online", sync)
    }
  }, [initialized, activated, parseStarted, resetAt, refresh])

  useEffect(() => {
    if (!lockedUntil) return
    // Background timers may be delayed. Count from the server deadline
    // and only unlock the button, never automatically resubmit a URL.
    let timer: ReturnType<typeof setTimeout>
    function tick() {
      const left = Math.max(0, lockedUntil - Date.now())
      setParseRetryIn(Math.ceil(left / 1000))
      if (!left) {
        setLockedUntil(0)
        setFailure((value) => (value === "busy" ? undefined : value))
        return
      }
      timer = setTimeout(tick, left % 1000 || 1000)
    }
    tick()
    return () => clearTimeout(timer)
  }, [lockedUntil])

  useEffect(() => {
    if (quota?.remaining === 0 && !quota.pending) track("download_quota_exhausted")
  }, [quota?.remaining, quota?.pending])

  function back() {
    renewal.current?.abort()
    clear()
    void refresh().catch((e: unknown) => setFailure(errorCode(e, "quota")))
  }
  function matchesSelection(t: TaskView) {
    return (
      t.videoId === media?.videoId &&
      t.format.type === type &&
      t.format.id === format?.id &&
      t.status !== "expired" &&
      t.status !== "failed" &&
      t.expiresAt > Date.now()
    )
  }
  const reusable = known.find(matchesSelection)

  // Regeneration is explicit. Re-read the shared quota first, reuse a newer
  // task if another tab created it, and abandon the action on navigation.
  async function start() {
    if (!media || !format || renewal.current) return
    setFailure(undefined)
    track("download_clicked", { type, format: format.extension, quality: format.quality })
    let existing = reusable
    let remaining = quota?.remaining
    if (job.expired && job.task) {
      const controller = new AbortController()
      renewal.current = controller
      invalidate(job.task.downloadId)
      try {
        // Keep the normal quota request timeout. Navigation revokes permission
        // to submit, even when an in-flight quota response is still usable.
        const fresh = await refresh()
        if (!fresh || controller.signal.aborted) return
        existing = fresh.tasks.find(matchesSelection)
        remaining = fresh.quota.remaining
      } catch (error: unknown) {
        setFailure(errorCode(error, "quota"))
        return
      } finally {
        renewal.current = null
      }
    }
    if (existing) {
      if (existing.expiresAt <= Date.now()) {
        await refresh().catch((e: unknown) => setFailure(errorCode(e, "quota")))
        return
      }
      track("download_task_reused")
      show(existing, "reuse")
      return
    }
    if (!remaining) return
    await job.start(media, format)
    await refresh().catch((e: unknown) => setFailure(errorCode(e, "quota")))
  }
  return {
    entry,
    media,
    type,
    format,
    quota,
    parseStarted,
    url,
    initialized,
    retryRead,
    lockedUntil,
    parseRetryIn,
    job,
    reusable,
    canRetryRead:
      initialized && activated && !parseStarted && ((!quota && !job.waiting) || !!restoreFailure),
    failure: restoreFailure ?? failure ?? job.failure,
    reset,
    parse,
    start,
    back,
    selectType,
    setFormat,
    setFailure,
  }
}
