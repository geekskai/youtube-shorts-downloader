import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { JSDOM } from "jsdom"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { useMediaDownloader } from "../hooks/useMediaDownloader"
import type { TaskView } from "../lib/media/task"

// Exercise the real hooks with a simulated browser clock. No provider or credentials are needed.
test("background, offline, Stop waiting and expiry keep the original download", (t) =>
  exerciseRecovery(t, 10000))
test("foreground and restore each check once past 60s without restarting polling", (t) =>
  exerciseRecovery(t, 70000))

async function exerciseRecovery(t: TestContext, backgroundMs: number) {
  const dom = new JSDOM("<main></main>", {
    url: "https://example.invalid/",
    pretendToBeVisual: true,
  })
  const { window } = dom
  const { document } = window
  const previous: Record<string, PropertyDescriptor | undefined> = {}
  for (const [name, value] of Object.entries({
    window,
    document,
    navigator: window.navigator,
    sessionStorage: window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous[name] = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
  }
  // Keep the fake clock focused on polling. Origin locking has its own test.
  Object.defineProperty(window.navigator, "locks", {
    value: { request: (_key: string, load: () => Promise<unknown>) => load() },
  })
  window.matchMedia = () => ({ matches: true })
  const root = createRoot(document.querySelector("main")!)
  t.after(async () => {
    await act(async () => root.unmount())
    window.close()
    for (const [name, descriptor] of Object.entries(previous)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else Reflect.deleteProperty(globalThis, name)
    }
  })
  t.mock.timers.enable({
    apis: ["Date", "setTimeout", "setInterval"],
    now: Date.UTC(2026, 11, 15, 12),
  })
  const tick = async (ms: number) =>
    act(async () => {
      t.mock.timers.tick(ms)
    })
  let model!: ReturnType<typeof useMediaDownloader>
  function Probe() {
    model = useMediaDownloader("home")
    return null
  }
  const format = {
    id: "137",
    type: "video" as const,
    extension: "mp4",
    mime: "video/mp4",
    size: 100,
    quality: "720p",
    bitrate: null,
    hasAudio: null,
  }
  const media = {
    videoId: "abcdefghijk",
    parseId: "parsed",
    videos: [format],
    audios: [],
    kind: "short",
  }
  let task: TaskView | undefined
  let creates = 0,
    checks = 0
  const quota = { limit: 3, remaining: 3, used: 0, pending: 0, resetAt: Date.now() + 43200000 }
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (!window.navigator.onLine) throw new TypeError("Offline")
    if (path === "/api/media/quota") return Response.json({ quota, tasks: task ? [task] : [] })
    if (path === "/api/media/parse") return Response.json(media)
    if (path === "/api/media/downloads" && init.method === "POST") {
      creates++
      const { requestId } = JSON.parse(String(init.body))
      task = {
        downloadId: requestId,
        videoId: media.videoId,
        format,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600000,
        status: "preparing",
        retryAfterMs: 3000,
      }
      // The provider accepted the request just before the connection dropped.
      Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false })
      throw new TypeError("Connection lost")
    }
    assert.ok(task)
    assert.equal(path, "/api/media/downloads/" + task.downloadId)
    checks++
    return Response.json({ quota, task })
  })
  await act(async () => root.render(createElement(Probe)))
  await act(async () => model.parse(media.videoId))
  await act(async () => model.start())
  assert.equal(creates, 1)
  assert.equal(model.job.task?.status, "reconciling")
  await tick(4000)
  assert.equal(checks, 0)
  Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true })
  await act(async () => {
    window.dispatchEvent(new window.Event("online"))
  })
  await tick(1)
  assert.equal(checks, 1)
  assert.equal(model.job.task?.status, "preparing")
  assert.equal(model.failure, undefined, "reconnecting must clear the stale offline message")
  async function visibility(hidden: boolean) {
    Object.defineProperty(document, "hidden", { configurable: true, value: hidden })
    await act(async () => {
      document.dispatchEvent(new window.Event("visibilitychange"))
    })
  }
  await visibility(true)
  // Returning after the automatic 60s budget gets exactly one status check.
  await tick(backgroundMs)
  assert.equal(checks, 1)
  await visibility(false)
  await tick(1)
  assert.equal(checks, 2)
  if (backgroundMs > 60000) {
    await tick(10000)
    assert.equal(checks, 2)
    // A restored task gets the same one-off check even after a refresh.
    await act(async () => model.job.show(task!))
    await tick(3001)
    assert.equal(checks, 3)
    await tick(10000)
    assert.equal(checks, 3)
  }
  const beforePause = checks
  await act(async () => model.job.pause())
  await visibility(true)
  await visibility(false)
  await tick(20000)
  assert.equal(checks, beforePause)
  assert.equal(model.job.stopped, true)
  await act(async () => {
    await model.job.checkAgain()
  })
  assert.equal(checks, beforePause + 1)
  assert.equal(model.job.task?.downloadId, task?.downloadId)
  await tick(600000)
  assert.equal(model.job.expired, true)
  assert.equal(creates, 1)
}
