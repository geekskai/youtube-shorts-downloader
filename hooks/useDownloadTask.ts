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
import { errorCode, request, savedTask } from "@/components/downloader/shared"

export function useDownloadTask(key: string, onQuota: (q: Quota) => void) {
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

  const show = useCallback(
    (next: TaskView, preservePause = false) => {
      active.current = next.downloadId
      savedTask(key, next.downloadId)
      setFile("")
      setFailure(undefined)
      if (!preservePause) setPaused(false)
      setTask(next)
      setNow(Date.now())
      setRetryAt(Date.now() + next.retryAfterMs)
      failures.current = 0
    },
    [key]
  )

  function clear() {
    active.current = ""
    savedTask(key, "")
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
  const loadFile = useCallback(async (id: string) => {
    try {
      const response = await request<{ url: string }>("downloads/" + id + "/file")
      if (active.current !== id) return
      setFile(response.url)
      setFailure(undefined)
    } catch (error: unknown) {
      if (active.current === id) setFailure(errorCode(error))
    }
  }, [])

  useEffect(() => {
    if (task?.status === "ready" && task.expiresAt > Date.now()) void loadFile(task.downloadId)
  }, [task, loadFile])

  const check = useCallback(
    async (id: string) => {
      if (inFlight.current || active.current !== id || document.hidden || !navigator.onLine) return
      inFlight.current = true
      setChecking(true)
      try {
        const response = await request<TaskResponse>("downloads/" + id)
        if (active.current !== id) return
        const next = response.task
        onQuota(response.quota)
        setNow(Date.now())
        setTask(next)
        setFailure(next.error)
        failures.current = next.error ? failures.current + 1 : 0
        const backoff = [0, 3000, 5000, 10000][Math.min(3, failures.current)]
        setRetryAt(
          Date.now() + Math.max(next.retryAfterMs, backoff, next.status === "creating" ? 3000 : 0)
        )
      } catch (error: unknown) {
        if (active.current !== id) return
        if (error instanceof MediaError && error.status === 410) {
          setTask((previous) => (previous ? { ...previous, status: "expired" } : undefined))
        } else {
          setFailure(errorCode(error))
          setRetryAt(
            Date.now() +
              Math.max(
                error instanceof MediaError ? error.retryAfterMs : 0,
                [3000, 5000, 10000][Math.min(failures.current++, 2)]
              )
          )
        }
      } finally {
        inFlight.current = false
        setChecking(false)
      }
    },
    [onQuota]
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
    function schedule() {
      clearTimeout(timeout)
      if (document.hidden || !navigator.onLine) return
      const delay = Math.max(0, retryAt - Date.now())
      if (Date.now() + delay >= (task?.createdAt ?? 0) + AUTO_WAIT_MS) return
      timeout = setTimeout(() => void check(id), delay)
    }
    function resume() {
      if (document.hidden) return
      setNow(Date.now())
      if (navigator.onLine) {
        setFailure(undefined)
        schedule()
      } else {
        clearTimeout(timeout)
        setFailure("offline")
      }
    }
    schedule()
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
  // same request ID; automatic retries can spend another 10 credits.
  async function start(media: ParsedMedia, format: Format) {
    if (action.current || Date.now() < retryAt) return
    action.current = true
    const requestId = crypto.randomUUID()
    const started = Date.now()
    show({
      downloadId: requestId,
      videoId: media.videoId,
      status: "creating",
      format,
      createdAt: started,
      expiresAt: started + LINK_TTL_MS,
      retryAfterMs: 30000,
    })
    try {
      const response = await request<TaskResponse>(
        "downloads",
        { parseId: media.parseId, formatId: format.id, type: format.type, requestId },
        AbortSignal.timeout(30000)
      )
      if (active.current !== requestId) return
      if (response.reused || response.task.status === "preparing") {
        track(response.reused ? "download_task_reused" : "download_task_created", {
          type: format.type,
          format: format.extension,
        })
      }
      // A user may have stopped waiting while the creation POST was still in flight.
      show(response.task, true)
      onQuota(response.quota)
    } catch (error: unknown) {
      if (active.current !== requestId) return
      if (error instanceof MediaError && error.code !== "unknown") {
        track("download_failed", { reason: error.code })
        clear()
        setFailure(error.code)
        setRetryAt(error.retryAfterMs ? Date.now() + error.retryAfterMs : 0)
      } else {
        setFailure("unknown")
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
      setPaused(true)
    },
    checkAgain: () => task && check(task.downloadId),
    refreshFile: () => task && loadFile(task.downloadId),
  }
}
