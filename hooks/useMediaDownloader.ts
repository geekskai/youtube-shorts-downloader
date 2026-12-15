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

export function useMediaDownloader(entry: Entry) {
  const initialType = entry === "mp3" || entry === "audio" ? "audio" : "video"
  const storageKey = "active-media-" + entry
  const [quota, setQuota] = useState<Quota>()
  const [known, setKnown] = useState<TaskView[]>([])
  const [url, setUrl] = useState("")
  const [media, setMedia] = useState<ParsedMedia>()
  const [type, setType] = useState<MediaType>(initialType)
  const [format, setFormat] = useState<Format>()
  const [parseStarted, setParseStarted] = useState(0)
  const [failure, setFailure] = useState<Failure>()
  const [lockedUntil, setLockedUntil] = useState(0)
  const [initialized, setInitialized] = useState(false)
  const parsing = useRef<AbortController | null>(null)
  // A successful status response also restores the quota after a lost POST.
  // Do not leave the disconnected banner covering a task that is already active again.
  const updateTaskQuota = useCallback((value: Quota) => {
    setQuota(value)
    setFailure((previous) =>
      previous && ["offline", "timeout", "invalid_response"].includes(previous)
        ? undefined
        : previous
    )
  }, [])
  const job = useDownloadTask(storageKey, updateTaskQuota)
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
    clear()
  }

  const refresh = useCallback(async () => {
    const snapshot = await loadQuota()
    updateTaskQuota(snapshot.quota)
    setKnown(snapshot.tasks)
    return snapshot
  }, [updateTaskQuota])

  async function parse(value: string) {
    if (Date.now() < lockedUntil) return
    reset(value)
    if (!canonicalUrl(value)) {
      setFailure("invalid_url")
      return
    }
    const controller = new AbortController()
    parsing.current = controller
    const started = Date.now()
    track("media_parse_start")
    setParseStarted(started)
    const timer = setTimeout(() => controller.abort(), 30000)
    try {
      if (!quota) await refresh()
      const parsed = await request<ParsedMedia>("parse", { url: value }, controller.signal)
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

  // Restore only the active page's task. A new incoming link should be parsed for free
  // and must never trigger a paid action or expose a previous download.
  const bootstrap = useRef({ parse, show })
  useEffect(() => {
    let disposed = false
    async function init() {
      try {
        const snapshot = await loadQuota()
        if (disposed) return
        setQuota(snapshot.quota)
        setKnown(snapshot.tasks)
        const incoming = new URLSearchParams(window.location.search).get("url")
        const saved = savedTask(storageKey)
        if (
          saved &&
          snapshot.tasks.some(
            (t) =>
              t.downloadId === saved && (!incoming || t.videoId === canonicalUrl(incoming)?.videoId)
          )
        ) {
          const restored = await request<TaskResponse>("downloads/" + saved + "?restore=1")
          if (disposed || !restored.media) return
          const item = restored.task
          setMedia(restored.media)
          setType(item.format.type)
          setFormat(item.format)
          const prefix = restored.media.kind === "short" ? "shorts/" : "watch?v="
          setUrl(incoming ?? "https://www.youtube.com/" + prefix + item.videoId)
          setQuota(restored.quota)
          track("download_task_reused", { type: item.format.type, format: item.format.extension })
          bootstrap.current.show(item)
        } else if (incoming) {
          await bootstrap.current.parse(incoming)
        }
      } catch (error: unknown) {
        const code = errorCode(error, "restore")
        if (!disposed) setFailure(code)
      } finally {
        if (!disposed) setInitialized(true)
      }
    }
    void init()
    return () => {
      disposed = true
      parsing.current?.abort()
    }
  }, [storageKey])

  // Expiration also returns any outstanding holds. Refresh without a visibility change
  // so an open formats panel cannot offer a new charged task as a free resume.
  const resetAt = known.reduce(
    (next, task) => Math.min(next, task.expiresAt),
    quota?.resetAt ?? Infinity
  )
  useEffect(() => {
    if (!initialized) return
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
  }, [initialized, resetAt, refresh])

  useEffect(() => {
    if (!lockedUntil) return
    const timer = setTimeout(() => setLockedUntil(0), Math.max(0, lockedUntil - Date.now()))
    return () => clearTimeout(timer)
  }, [lockedUntil])

  useEffect(() => {
    if (quota?.remaining === 0 && !quota.pending) track("download_quota_exhausted")
  }, [quota?.remaining, quota?.pending])

  function back() {
    clear()
    void refresh().catch((e: unknown) => setFailure(errorCode(e, "quota")))
  }
  const reusable = known.find(
    (t) =>
      t.videoId === media?.videoId &&
      t.format.type === type &&
      t.format.id === format?.id &&
      t.expiresAt > Date.now()
  )
  // Resolves after opening an existing task or submitting once and refreshing quota.
  async function start() {
    if (!media || !format) return
    setFailure(undefined)
    track("download_clicked", { type, format: format.extension, quality: format.quality })
    if (reusable) {
      if (reusable.expiresAt <= Date.now()) {
        await refresh().catch((e: unknown) => setFailure(errorCode(e, "quota")))
        return
      }
      track("download_task_reused")
      show(reusable)
      return
    }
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
    lockedUntil,
    job,
    reusable,
    failure: failure ?? job.failure,
    reset,
    parse,
    start,
    back,
    selectType,
    setFormat,
    setFailure,
  }
}
