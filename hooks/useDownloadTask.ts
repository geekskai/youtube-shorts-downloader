"use client"
import { track } from "@/components/downloader/events"
import { useCallback, useEffect, useRef, useState } from "react"
import { MediaError, type Failure } from "@/lib/media/errors"
import type { Format, ParsedMedia } from "@/lib/media/formats"
import {
  AUTO_WAIT_MS,
  LINK_TTL_MS,
  type Quota,
  type TaskResponse,
  type TaskView,
} from "@/lib/media/task"
import { errorCode, request, savedTask, retryDelay } from "@/components/downloader/shared"

export function useDownloadTask(
  key: string,
  beginQuotaRead: () => (q: Quota, status: TaskView["status"]) => Promise<void>,
  invalidate: (id: string) => void
) {
  const [task, setTask] = useState<TaskView>()
  const [file, setFile] = useState("")
  const [paused, setPaused] = useState(false)
  const [checking, setChecking] = useState(false)
  const [failure, setFailure] = useState<Failure>()
  const [now, setNow] = useState(0)
  const [retryAt, setRetryAt] = useState(0)
  const active = useRef("")
  const inFlight = useRef(false)
  const failures = useRef(0)
  const action = useRef(false)
  const restorePending = useRef(false)
  const pauseKey = key + "-paused"

  const show = useCallback(
    (next: TaskView, source: "restore" | "start" | "response" | "reuse" = "restore") => {
      active.current = next.downloadId
      // A persisted creating task can already have a paid receipt. Its first
      // status GET performs reconciliation even beyond the polling deadline.
      restorePending.current = source === "restore" || source === "reuse"
      // If B was paused before the server resolved it to A, carry the pause
      // across that same alias resolution, but never to a different start.
      const previous = savedTask(key)
      const wasPaused = !!previous && savedTask(pauseKey) === previous
      const keepPause = wasPaused && (source === "restore" || source === "response")
      savedTask(key, next.downloadId)
      savedTask(pauseKey, keepPause ? next.downloadId : "")
      if (source !== "response") setPaused(keepPause)
      setFile("")
      setFailure(undefined)
      setTask(next)
      setNow(Date.now())
      setRetryAt(Date.now() + next.retryAfterMs)
      failures.current = 0
    },
    [key, pauseKey]
  )

  function clear() {
    active.current = ""
    savedTask(key, "")
    savedTask(pauseKey, "")
    setFile("")
    setTask(undefined)
    setPaused(false)
    setFailure(undefined)
    setRetryAt(0)
  }

  useEffect(() => {
    if ((!task && !retryAt) || task?.status === "expired") return
    const timer = setInterval(() => {
      const timestamp = Date.now()
      setNow(timestamp)
      if (!task && retryAt <= timestamp) setRetryAt(0)
      if (task && timestamp >= task.expiresAt) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [task, retryAt])

  // Resolve the URL before the click so native saving and sharing keep the user's gesture.
  const loadFile = useCallback(
    async (id: string) => {
      try {
        const response = await request<{ url: string }>("downloads/" + id + "/file")
        if (active.current !== id) return
        setFile(response.url)
        setFailure(undefined)
      } catch (error: unknown) {
        const code = errorCode(error, "file")
        // A definitive expiry also invalidates the formats panel if the user
        // left this task while the signed address was loading.
        if (code === "expired") invalidate(id)
        if (active.current !== id) return
        if (code === "expired") {
          setFile("")
          setTask((previous) => (previous ? { ...previous, status: "expired" } : undefined))
          return
        }
        setFailure(code)
      }
    },
    [invalidate]
  )

  useEffect(() => {
    if (task?.status === "ready" && task.expiresAt > Date.now()) void loadFile(task.downloadId)
  }, [task, loadFile])

  const check = useCallback(
    async (id: string) => {
      if (inFlight.current || active.current !== id || document.hidden || !navigator.onLine) return
      inFlight.current = true
      const onQuota = beginQuotaRead()
      setChecking(true)
      try {
        const response = await request<TaskResponse>("downloads/" + id)
        const next = response.task
        // Back detaches the UI, not the reservation. A terminal response
        // can release a slot after the formats panel already read its quota.
        if (active.current !== id) {
          if (["failed", "ready", "expired"].includes(next.status))
            await onQuota(response.quota, next.status)
          return
        }
        // A lost creation response may have reused another request's task.
        if (next.downloadId !== id) {
          active.current = next.downloadId
          savedTask(key, next.downloadId)
          if (savedTask(pauseKey) === id) savedTask(pauseKey, next.downloadId)
        }
        setNow(Date.now())
        setTask(next)
        setFailure(next.error)
        failures.current = next.error ? failures.current + 1 : 0
        const backoff = retryDelay(failures.current)
        setRetryAt(
          Date.now() + Math.max(next.retryAfterMs, backoff, next.status === "creating" ? 3000 : 0)
        )
        await onQuota(response.quota, next.status)
      } catch (error: unknown) {
        const code = errorCode(error, "status")
        if (active.current !== id) return
        if (error instanceof MediaError && error.status === 410) {
          setTask((previous) => (previous ? { ...previous, status: "expired" } : undefined))
        } else {
          setFailure(code)
          setRetryAt(
            Date.now() +
              Math.max(
                error instanceof MediaError ? error.retryAfterMs : 0,
                retryDelay(++failures.current)
              )
          )
        }
      } finally {
        inFlight.current = false
        setChecking(false)
      }
    },
    [beginQuotaRead, key, pauseKey]
  )

  const expired = !!task && (task.status === "expired" || now >= task.expiresAt)
  const waiting = !!task && !expired && !["ready", "failed"].includes(task.status)
  const elapsed = task ? Math.max(0, (task.readyAt ?? now) - task.createdAt) : 0
  const stopped = paused || elapsed >= AUTO_WAIT_MS
  const reported = useRef(new Set<string>())
  useEffect(() => {
    if (!task) return
    function once(event: Parameters<typeof track>[0]) {
      const key = task?.downloadId + event
      if (reported.current.has(key)) return
      reported.current.add(key)
      track(event, { elapsedMs: elapsed, type: task?.format.type, format: task?.format.extension })
    }
    if (task.status === "ready") once("download_task_ready")
    if (task.status === "failed") once("download_failed")
    if (waiting && !paused) {
      if (elapsed >= 15000) once("download_wait_15s")
      if (elapsed >= 30000) once("download_wait_30s")
      if (elapsed >= 60000) once("download_wait_60s")
    }
  }, [task, elapsed, waiting, paused])

  useEffect(() => {
    if (!task || !waiting || paused || checking) return
    const id = task.downloadId
    let timeout: ReturnType<typeof setTimeout>
    // Returning or restoring may check once past 60s, without restarting
    // polling. A manual pause, expiry and server retry delay still take priority.
    const deadline = task.createdAt + AUTO_WAIT_MS
    const expiresAt = task.expiresAt
    function schedule(once = false) {
      clearTimeout(timeout)
      if (document.hidden || !navigator.onLine) return
      const delay = Math.max(0, retryAt - Date.now())
      if (Date.now() + delay >= expiresAt || (!once && Date.now() + delay >= deadline)) return
      timeout = setTimeout(() => {
        if (Date.now() >= expiresAt) return
        restorePending.current = false
        void check(id)
      }, delay)
    }
    function resume() {
      if (document.hidden) return
      setNow(Date.now())
      if (navigator.onLine) {
        setFailure(undefined)
        schedule(true)
      } else {
        clearTimeout(timeout)
        setFailure("offline")
      }
    }
    schedule(restorePending.current)
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("online", resume)
    window.addEventListener("offline", resume)
    return () => {
      clearTimeout(timeout)
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("online", resume)
      window.removeEventListener("offline", resume)
    }
  }, [task, waiting, checking, paused, retryAt, check])

  // One explicit user action creates one request. If the response is lost, inspect the
  // same request ID; a gateway error may hide an accepted charge.
  async function start(media: ParsedMedia, format: Format) {
    if (action.current || (!expired && Date.now() < retryAt)) return
    action.current = true
    const onQuota = beginQuotaRead()
    const requestId = crypto.randomUUID()
    const started = Date.now()
    show(
      {
        downloadId: requestId,
        videoId: media.videoId,
        status: "creating",
        format,
        createdAt: started,
        expiresAt: started + LINK_TTL_MS,
        retryAfterMs: 30000,
      },
      "start"
    )
    try {
      const response = await request<TaskResponse>("downloads", {
        body: { parseId: media.parseId, formatId: format.id, type: format.type, requestId },
        signal: AbortSignal.timeout(30000),
      })
      if (active.current !== requestId) return
      if (response.reused || response.task.status === "preparing") {
        track(response.reused ? "download_task_reused" : "download_task_created", {
          type: format.type,
          format: format.extension,
        })
      }
      // A user may have stopped waiting while the creation POST was still in flight.
      show(response.task, "response")
      await onQuota(response.quota, response.task.status)
    } catch (error: unknown) {
      const code = errorCode(error, "create")
      if (active.current !== requestId) return
      // A broken JSON response can hide an accepted charge. Never clear the
      // original request ID or offer a second POST on a transport error.
      if (
        error instanceof MediaError &&
        !["unknown", "invalid_response", "timeout", "offline", "service"].includes(code)
      ) {
        track("download_failed", { reason: error.code })
        clear()
        setFailure(error.code)
        setRetryAt(error.retryAfterMs ? Date.now() + error.retryAfterMs : 0)
      } else {
        setFailure(code === "service" ? "unknown" : code)
        setTask((prev) => (prev ? { ...prev, status: "reconciling" } : undefined))
        setRetryAt(Date.now() + 3000)
      }
    } finally {
      action.current = false
    }
  }

  return {
    task,
    now,
    expired,
    elapsed,
    stopped,
    waiting,
    checking,
    file,
    failure,
    show,
    clear,
    start,
    retryIn: Math.max(0, Math.ceil((retryAt - now) / 1000)),
    pause: () => {
      track("download_wait_stopped", { elapsedMs: elapsed })
      savedTask(pauseKey, active.current)
      setPaused(true)
    },
    // Resolves after the status GET and any required quota refresh. It
    // does not restart polling or create another provider request.
    checkAgain: async () => {
      if (task) await check(task.downloadId)
    },
    refreshFile: () => task && loadFile(task.downloadId),
  }
}
