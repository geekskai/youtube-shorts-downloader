import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { NextIntlClientProvider } from "next-intl"
import MediaDownloader from "../components/downloader/MediaDownloader"
import messages from "../messages/en.json"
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

function browser(t: TestContext) {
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
    parseId: crypto.randomUUID(),
    title: "Test",
    author: "",
    thumbnail: "",
    durationSeconds: 12,
    isLive: false,
    videos: [format],
    audios: [],
    kind: "short" as const,
  }
  // A new React tree reuses only the tab's sessionStorage, as on a reload.
  let generation = 0
  async function mountDownloader(entry: Parameters<typeof MediaDownloader>[0]["entry"] = "home") {
    window.HTMLElement.prototype.scrollIntoView = () => {}
    // next-intl requires children in the provider props even in a test without JSX.
    const provider = {
      locale: "en",
      timeZone: "UTC" as const,
      messages: { MediaDownloader: messages.MediaDownloader },
      children: createElement(MediaDownloader, { entry }),
    }
    await act(async () => root.render(createElement(NextIntlClientProvider, provider)))
  }
  async function mount() {
    await act(async () => root.render(createElement(Probe, { key: ++generation })))
  }
  const quota = { limit: 3, remaining: 3, used: 0, pending: 0, resetAt: Date.now() + 43200000 }
  return {
    window,
    document,
    tick,
    mount,
    mountDownloader,
    format,
    media,
    quota,
    get model() {
      return model
    },
  }
}

function snapshot(quota: unknown, tasks: TaskView[] = []) {
  return Response.json({ quota, tasks }, { headers: { "x-media-session": "a".repeat(64) } })
}

async function exerciseRecovery(t: TestContext, backgroundMs: number) {
  const page = browser(t)
  const { window, document, tick, format, media, quota } = page
  let task: TaskView | undefined
  let creates = 0,
    checks = 0
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (!window.navigator.onLine) throw new TypeError("Offline")
    if (path === "/api/media/quota") return snapshot(quota, task ? [task] : [])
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
  await page.mount()
  await act(async () => page.model.parse(media.videoId))
  await act(async () => page.model.start())
  assert.equal(creates, 1)
  assert.equal(page.model.job.task?.status, "reconciling")
  await tick(4000)
  assert.equal(checks, 0)
  Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true })
  await act(async () => {
    window.dispatchEvent(new window.Event("online"))
  })
  await tick(1)
  assert.equal(checks, 1)
  assert.equal(page.model.job.task?.status, "preparing")
  assert.equal(page.model.failure, undefined, "reconnecting must clear the stale offline message")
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
    await act(async () => page.model.job.show(task!))
    await tick(3001)
    assert.equal(checks, 3)
    await tick(10000)
    assert.equal(checks, 3)
  }
  const beforePause = checks
  await act(async () => page.model.job.pause())
  await visibility(true)
  await visibility(false)
  await tick(20000)
  assert.equal(checks, beforePause)
  assert.equal(page.model.job.stopped, true)
  await act(async () => {
    await page.model.job.checkAgain()
  })
  assert.equal(checks, beforePause + 1)
  assert.equal(page.model.job.task?.downloadId, task?.downloadId)
  await tick(600000)
  assert.equal(page.model.job.expired, true)
  assert.equal(creates, 1)
}

// Model one server task. The alias exists only on the server until the first
// successful status lookup. A failed test must never fall through to real fetch.
function session(t: TestContext) {
  const page = browser(t)
  const { media, format, quota } = page
  const task: TaskView = {
    downloadId: crypto.randomUUID(),
    videoId: media.videoId,
    format,
    createdAt: Date.now(),
    expiresAt: Date.now() + 600000,
    status: "preparing",
    retryAfterMs: 0,
  }
  const state = {
    task,
    creates: 0,
    checks: 0,
    files: 0,
    restores: [] as string[],
    alias: "",
    denied: false,
    restoreOffline: false,
    invalidStatus: false,
    invalidQuota: false,
    brokenFile: false,
    expiredFile: false,
    brokenCreate: false,
    lostService: false,
  }
  const endpoint = "/api/media/downloads"
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (path === "/api/media/quota") {
      return snapshot(
        state.invalidQuota ? { ...quota, remaining: 20 } : quota,
        state.creates ? [task] : []
      )
    }
    if (path === "/api/media/parse") {
      const { url } = JSON.parse(String(init.body))
      return Response.json({ ...media, videoId: url })
    }
    if (path === endpoint && init.method === "POST") {
      state.creates++
      state.alias = JSON.parse(String(init.body)).requestId
      quota.pending = 1
      quota.remaining = 2
      if (state.lostService) return Response.json({ error: "service" }, { status: 503 })
      if (state.brokenCreate) return Response.json({ quota, task: { downloadId: state.alias } })
      throw new TypeError("Simulated lost response")
    }
    if (path.endsWith("?restore=1")) {
      state.restores.push(path)
      if (state.restoreOffline) throw new TypeError("Offline during restore")
      if (state.denied) return Response.json({ error: "expired" }, { status: 410 })
      return Response.json({ task, quota, media })
    }
    if (path === endpoint + "/" + task.downloadId + "/file") {
      state.files++
      return Response.json({
        url: state.brokenFile ? "" : "https://example.invalid/file",
        expiresAt: state.expiredFile ? Date.now() - 1 : task.expiresAt,
      })
    }
    assert.equal(path, endpoint + "/" + task.downloadId)
    state.checks++
    return Response.json({
      task: state.invalidStatus ? { ...task, format: undefined } : task,
      quota,
    })
  })
  async function start() {
    await page.mount()
    await act(async () => page.model.parse(media.videoId))
    await act(async () => page.model.start())
    assert.equal(state.creates, 1)
  }
  return { page, state, start }
}

test("R08: remount resolves the lost reuse response by alias, never by another owner", async (t) => {
  const { page, state, start } = session(t)
  await start()
  assert.equal(sessionStorage.getItem("active-media-home"), state.alias)
  await page.mount()
  assert.deepEqual(state.restores, ["/api/media/downloads/" + state.alias + "?restore=1"])
  assert.equal(page.model.job.task?.downloadId, state.task.downloadId)
  assert.equal(sessionStorage.getItem("active-media-home"), state.task.downloadId)
  assert.equal(page.model.quota?.pending, 1)
  state.denied = true
  await page.mount()
  assert.equal(page.model.job.task, undefined)
  assert.equal(page.model.media, undefined)
  assert.equal(state.creates, 1)
})

test("R08: a failed restore stays retryable after reconnect and never replaces a new link", async (t) => {
  const { page, state, start } = session(t)
  await start()
  state.restoreOffline = true
  await page.mount()
  assert.equal(page.model.failure, "offline")
  assert.equal(sessionStorage.getItem("active-media-home"), state.alias)
  state.restoreOffline = false
  await act(async () => {
    page.window.dispatchEvent(new page.window.Event("online"))
  })
  assert.equal(page.model.canRetryRead, true)
  await act(async () => page.model.retryRead())
  assert.equal(page.model.job.task?.downloadId, state.task.downloadId)
  assert.equal(page.model.failure, undefined)
  page.window.history.replaceState({}, "", "?url=zyxwvutsrqp")
  await page.mount()
  assert.equal(page.model.job.task, undefined)
  assert.equal(page.model.media?.videoId, "zyxwvutsrqp")
  assert.equal(sessionStorage.getItem("active-media-home"), null)
  assert.equal(state.creates, 1)
})

test("R09: stopping before alias resolution persists across reloads", async (t) => {
  const { page, state, start } = session(t)
  await start()
  await act(async () => page.model.job.pause())
  await page.mount()
  assert.equal(page.model.job.task?.downloadId, state.task.downloadId)
  await page.mount()
  await page.tick(5000)
  assert.equal(page.model.job.stopped, true)
  assert.equal(state.checks, 0)
  assert.equal(state.creates, 1)
})

test("R09: a 75s creating receipt gets one status check on remount, respecting pause and expiry", async (t) => {
  const { page, state, start } = session(t)
  state.task.status = "creating"
  state.task.retryAfterMs = 2000
  await start()
  state.task.createdAt -= 75000
  await page.mount()
  assert.equal(page.model.job.stopped, true)
  await act(async () => {
    page.document.dispatchEvent(new page.window.Event("visibilitychange"))
    page.window.dispatchEvent(new page.window.Event("online"))
  })
  await page.tick(1999)
  assert.equal(state.checks, 0)
  await page.tick(1)
  assert.equal(state.checks, 1)
  await page.tick(15000)
  assert.equal(state.checks, 1)
  await act(async () => page.model.job.pause())
  await page.mount()
  await page.tick(5000)
  assert.equal(state.checks, 1)
  await act(async () => page.model.job.checkAgain())
  assert.equal(state.checks, 2)
  sessionStorage.removeItem("active-media-home-paused")
  state.task.expiresAt = Date.now() - 1
  await page.mount()
  await page.tick(5000)
  assert.equal(page.model.job.task, undefined)
  assert.equal(page.model.job.file, "")
  assert.equal(state.checks, 2)
  assert.equal(state.creates, 1)
})

test("R12: malformed creation and status preserve the original handle for GET-only recovery", async (t) => {
  const { page, state, start } = session(t)
  state.brokenCreate = true
  await start()
  assert.equal(page.model.failure, "invalid_response")
  assert.equal(page.model.job.task?.downloadId, state.alias)
  await page.mount()
  state.invalidStatus = true
  await page.tick(1)
  assert.equal(page.model.failure, "invalid_response")
  assert.equal(page.model.job.task?.format.extension, "mp4")
  assert.equal(sessionStorage.getItem("active-media-home"), state.task.downloadId)
  state.invalidStatus = false
  await page.tick(3001)
  assert.equal(state.checks, 2)
  assert.equal(page.model.failure, undefined)
  assert.equal(state.creates, 1)
})

test("R13: empty file address offers retry, expired file cannot be saved", async (t) => {
  const { page, state, start } = session(t)
  await start()
  state.task.status = "ready"
  state.task.readyAt = Date.now()
  Object.assign(page.quota, { pending: 0, used: 1 })
  state.brokenFile = true
  await page.mount()
  assert.equal(page.model.job.failure, "invalid_response")
  assert.equal(page.model.job.file, "")
  state.brokenFile = false
  await act(async () => page.model.job.refreshFile())
  assert.equal(page.model.job.file, "https://example.invalid/file")
  assert.equal(page.model.quota?.used, 1)
  assert.equal(state.files, 2)
  state.expiredFile = true
  await page.mount()
  assert.equal(page.model.job.expired, true)
  assert.equal(page.model.job.file, "")
  assert.equal(state.creates, 1)
  assert.equal(state.checks, 0)
})

test("R14: stale quota is revoked on invalid refresh and restored by a fresh snapshot", async (t) => {
  const { page, state } = session(t)
  await page.mount()
  await act(async () => page.model.parse(page.media.videoId))
  const sync = () =>
    act(async () => {
      page.window.dispatchEvent(new page.window.Event("online"))
    })
  state.invalidQuota = true
  await sync()
  assert.equal(page.model.failure, "invalid_response")
  assert.equal(page.model.quota, undefined)
  await act(async () => page.model.start())
  state.invalidQuota = false
  Object.assign(page.quota, { limit: 5, used: 2, remaining: 3 })
  await sync()
  assert.deepEqual(page.model.quota, page.quota)
  assert.equal(page.model.failure, undefined)
  assert.equal(state.creates, 0)
})

test("R26: late quota success or failure cannot replace a newer exhausted snapshot", async (t) => {
  const page = browser(t)
  let delayed = false,
    creates = 0
  let complete!: (response: Response) => void
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path === "/api/media/parse") return Response.json(page.media)
    if (path === "/api/media/downloads") creates++
    if (delayed)
      return new Promise<Response>((resolve) => {
        complete = resolve
      })
    return snapshot(page.quota)
  })
  await page.mount()
  await act(async () => page.model.parse(page.media.videoId))
  for (const stale of [snapshot(page.quota), Response.json({})]) {
    delayed = true
    await act(async () => {
      page.window.dispatchEvent(new page.window.Event("online"))
    })
    delayed = false
    Object.assign(page.quota, { used: 3, remaining: 0 })
    await act(async () => {
      page.document.dispatchEvent(new page.window.Event("visibilitychange"))
    })
    await act(async () => complete(stale))
    assert.equal(page.model.quota?.remaining, 0)
    assert.equal(page.model.failure, undefined)
    await act(async () => page.model.start())
    assert.equal(creates, 0)
  }
})

test("R27: idle visits and connectivity events do not initialize quota until valid input", async (t) => {
  const page = browser(t)
  const paths: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string) => {
    paths.push(path)
    return path.endsWith("/quota") ? snapshot(page.quota) : Response.json(page.media)
  })
  await page.mount()
  await act(async () => {
    page.window.dispatchEvent(new page.window.Event("online"))
    page.document.dispatchEvent(new page.window.Event("visibilitychange"))
    await page.model.parse("invalid")
  })
  assert.deepEqual(paths, [])
  assert.equal(page.model.canRetryRead, false)
  await act(async () => page.model.parse(page.media.videoId))
  assert.deepEqual(paths, ["/api/media/quota", "/api/media/parse"])
  paths.length = 0
  page.window.history.replaceState({}, "", "?url=" + page.media.videoId)
  await page.mount()
  assert.deepEqual(paths, ["/api/media/quota", "/api/media/parse"])
})

// A 503 may be returned by a gateway after the upstream accepted the POST.
test("R32: service errors preserve the handle across refresh and recover using GET", async (t) => {
  const { page, state, start } = session(t)
  state.lostService = true
  await start()
  assert.equal(page.model.job.task?.status, "reconciling")
  assert.equal(sessionStorage.getItem("active-media-home"), state.alias)
  await page.mount()
  assert.deepEqual(state.restores, ["/api/media/downloads/" + state.alias + "?restore=1"])
  assert.equal(page.model.job.task?.downloadId, state.task.downloadId)
  assert.equal(state.creates, 1)
})

for (const kind of ["status", "create"] as const) {
  test(
    (kind === "status" ? "R38" : "R39") +
      ": a late " +
      kind +
      " response cannot overwrite fresh quota",
    async (t) => {
      const { page, state, start } = session(t)
      if (kind === "status") {
        await start()
        await page.mount()
      } else {
        await page.mount()
        await act(async () => page.model.parse(page.media.videoId))
      }
      const original = globalThis.fetch
      let resume!: () => void
      const waiting = new Promise<void>((resolve) => {
        resume = resolve
      })
      const endpoint = "/api/media/downloads"
      const stale = Response.json({
        task: state.task,
        quota: { ...page.quota, remaining: 2, pending: 1 },
      })
      t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
        if (kind === "create" && path === endpoint) {
          state.creates++
          await waiting
          return stale
        }
        if (kind === "status" && path === endpoint + "/" + state.task.downloadId) {
          await waiting
          return stale
        }
        return original(path, init)
      })
      let pending: Promise<unknown> | undefined
      await act(async () => {
        pending =
          kind === "status"
            ? page.model.job.checkAgain()
            : page.model.job.start(page.media, page.format)
      })
      Object.assign(page.quota, { used: 2, pending: 1, remaining: 0 })
      await act(async () => {
        page.window.dispatchEvent(new page.window.Event("online"))
      })
      assert.equal(page.model.quota?.remaining, 0)
      await act(async () => {
        resume()
        await pending
      })
      assert.equal(page.model.quota?.remaining, 0)
      assert.equal(page.model.job.task?.downloadId, state.task.downloadId)
      assert.equal(state.creates, 1)
    }
  )
}

test("R42: first parse deadline includes bootstrap and ignores a late quota response", async (t) => {
  const page = browser(t)
  let resume!: () => void
  const blocked = new Promise<void>((resolve) => {
    resume = resolve
  })
  let signal: AbortSignal | undefined
  const paths: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    paths.push(path)
    if (path.endsWith("/quota")) {
      signal = init.signal ?? undefined
      await blocked
      return snapshot(page.quota)
    }
    return Response.json(page.media)
  })
  await page.mount()
  let settled = false
  let pending: Promise<void>
  await act(async () => {
    pending = page.model.parse(page.media.videoId).then(() => {
      settled = true
    })
  })
  await page.tick(29999)
  assert.ok(page.model.parseStarted)
  await page.tick(1)
  assert.equal(page.model.parseStarted, 0)
  assert.equal(page.model.failure, "timeout")
  assert.equal(signal?.aborted, true)
  assert.equal(settled, true)
  await act(async () => {
    resume()
    await pending
  })
  assert.equal(page.model.quota, undefined)
  assert.deepEqual(paths, ["/api/media/quota"])
  await act(async () => page.model.parse(page.media.videoId))
  assert.equal(page.model.media?.videoId, page.media.videoId)
})

for (const scenario of ["R52", "R65", "R66"]) {
  test(
    scenario +
      ": a terminal check commits after a newer quota read and refreshes the released slot",
    async (t) => {
      const { page, state, start } = session(t)
      await start()
      await page.mount()
      const original = globalThis.fetch
      let resume!: () => void
      const blocked = new Promise<void>((resolve) => {
        resume = resolve
      })
      Object.assign(page.quota, { used: 2, remaining: 0, pending: 1 })
      let reads = 0
      t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
        if (path.endsWith("/quota")) {
          reads++
          return snapshot(page.quota, page.quota.pending ? [state.task] : [])
        }
        if (path.endsWith(state.task.downloadId)) {
          await blocked
          Object.assign(page.quota, { pending: 0, remaining: 1 })
          return Response.json({
            task: { ...state.task, status: "failed", error: "retry" },
            quota: page.quota,
          })
        }
        return original(path, init)
      })
      let pending: Promise<unknown> | undefined
      await act(async () => {
        pending = page.model.job.checkAgain()
      })
      if (scenario === "R52")
        await act(async () => {
          page.window.dispatchEvent(new page.window.Event("online"))
        })
      else {
        await act(async () => page.model.job.pause())
        await act(async () => page.model.back())
        if (scenario === "R66")
          await act(async () => page.model.setFormat({ ...page.format, id: "other" }))
      }
      assert.equal(page.model.quota?.remaining, 0)
      await act(async () => {
        resume()
        await pending
      })
      assert.equal(page.model.job.task?.status, scenario === "R52" ? "failed" : undefined)
      if (scenario === "R66") assert.equal(page.model.format?.id, "other")
      assert.equal(reads, 2)
      assert.equal(page.model.quota?.remaining, 1)
      assert.equal(page.model.quota?.pending, 0)
      assert.equal(state.creates, 1)
    }
  )
}
for (const regenerate of [false, true]) {
  test(
    (regenerate ? "R68" : "R67") +
      ": a file 410 invalidates cached ready tasks before explicit regeneration",
    async (t) => {
      const { page, state, start } = session(t)
      await start()
      state.task.status = "ready"
      state.task.readyAt = Date.now()
      Object.assign(page.quota, { pending: 0, used: 1, remaining: 2 })
      const original = globalThis.fetch
      let reads = 0,
        creates = 0
      const oldId = state.task.downloadId
      t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
        if (path.endsWith("/file")) return Response.json({ error: "expired" }, { status: 410 })
        if (path.endsWith("/quota")) {
          reads++
          return snapshot(page.quota, [state.task])
        }
        if (path.endsWith("/downloads") && init.method === "POST") {
          creates++
          assert.ok(reads >= 3)
          const { requestId } = JSON.parse(String(init.body))
          assert.notEqual(requestId, oldId)
          return Response.json({
            task: { ...state.task, downloadId: requestId, status: "preparing", readyAt: undefined },
            quota: page.quota,
          })
        }
        return original(path, init)
      })
      await page.mount()
      assert.equal(page.model.job.expired, true)
      assert.equal(creates, 0)
      if (!regenerate) {
        await act(async () => page.model.back())
        assert.equal(page.model.reusable, undefined)
        assert.equal(page.model.format?.id, page.format.id)
        assert.equal(creates, 0)
        return
      }
      Object.assign(page.quota, { used: 3, remaining: 0 })
      await act(async () => page.model.start())
      assert.equal(reads, 2)
      assert.equal(creates, 0)
      Object.assign(page.quota, { used: 1, remaining: 2 })
      // Exercise the actual expired panel and two clicks in the same turn.
      await page.mountDownloader()
      const generate = Array.from<HTMLButtonElement>(page.document.querySelectorAll("button")).find(
        (button) => button.textContent === messages.MediaDownloader.generate
      )
      assert.ok(generate && !generate.disabled)
      assert.equal(creates, 0)
      await act(async () => {
        generate.click()
        generate.click()
      })
      assert.equal(creates, 1)
      assert.equal(reads, 5)
      assert.equal(generate.isConnected, false)
      assert.notEqual(page.window.sessionStorage.getItem("active-media-home"), oldId)
    }
  )
}

test("R53: the rendered retry button continues parsing after the first quota deadline", async (t) => {
  const page = browser(t)
  const paths: string[] = []
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    paths.push(path)
    if (paths.length === 1)
      await new Promise((_, reject) =>
        init.signal?.addEventListener("abort", () => reject(new Error("timeout")))
      )
    if (path.endsWith("/quota")) return snapshot(page.quota)
    assert.equal(path, "/api/media/parse")
    assert.equal(JSON.parse(String(init.body)).url, page.media.videoId)
    return Response.json(page.media)
  })
  await page.mountDownloader()
  const paste = new page.window.Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => page.media.videoId } })
  await act(async () => {
    page.document.querySelector("input")!.dispatchEvent(paste)
  })
  await page.tick(30000)
  const retry = Array.from<HTMLButtonElement>(page.document.querySelectorAll("button")).find(
    (btn) => btn.textContent === messages.MediaDownloader.retry
  )
  assert.ok(retry)
  await act(async () => retry.click())
  assert.deepEqual(paths, ["/api/media/quota", "/api/media/quota", "/api/media/parse"])
  assert.ok(page.document.querySelector('[role="group"]'))
})

async function pasteSample(page: ReturnType<typeof browser>) {
  const paste = new page.window.Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(paste, "clipboardData", { value: { getData: () => page.media.videoId } })
  await act(async () => {
    page.document.querySelector("input")!.dispatchEvent(paste)
  })
}

test("R69: a parse rate limit counts down, unlocks and never retries by itself", async (t) => {
  const page = browser(t)
  let parses = 0
  t.mock.method(globalThis, "fetch", async (path: string) => {
    if (path.endsWith("/quota")) return snapshot(page.quota)
    assert.equal(path, "/api/media/parse")
    parses++
    return Response.json({ error: "busy", retryAfterMs: 9000 }, { status: 429 })
  })
  await page.mountDownloader()
  await pasteSample(page)
  const button = page.document.querySelector<HTMLButtonElement>('button[type="submit"]')!
  assert.ok(button.disabled)
  assert.match(button.textContent!, /9s/)
  await page.tick(3000)
  assert.match(button.textContent!, /6s/)
  await pasteSample(page)
  assert.equal(parses, 1)
  await page.tick(6000)
  assert.equal(button.disabled, false)
  assert.equal(button.textContent, messages.MediaDownloader.options)
  assert.equal(parses, 1)
})

test("R70: clearing the URL keeps a full touch target and returns focus to the input", async (t) => {
  const page = browser(t)
  t.mock.method(globalThis, "fetch", async (path: string) =>
    path.endsWith("/quota") ? snapshot(page.quota) : Response.json(page.media)
  )
  await page.mountDownloader()
  await pasteSample(page)
  const clear = page.document.querySelector<HTMLButtonElement>('button[aria-label="Clear link"]')!
  assert.ok(clear.classList.contains("min-w-12") && clear.classList.contains("min-h-12"))
  await act(async () => clear.click())
  assert.equal(page.document.activeElement, page.document.querySelector("input"))
})

for (const entry of ["home", "video", "mp4", "webm", "audio", "mp3"] as const) {
  test(
    "R80: " + entry + " uses the shared picker and can switch type without creating a task",
    async (t) => {
      const page = browser(t)
      const audio = {
        ...page.format,
        type: "audio",
        id: "0",
        extension: "m4a",
        mime: "audio/mp4",
        quality: "128 kbps",
        size: null,
      }
      let parses = 0
      t.mock.method(globalThis, "fetch", async (path: string) => {
        if (path.endsWith("/quota")) return snapshot(page.quota)
        assert.equal(path, "/api/media/parse")
        parses++
        return Response.json({
          ...page.media,
          videos: [
            page.format,
            { ...page.format, id: "248", mime: "video/webm", extension: "webm" },
          ],
          audios: [audio, { ...audio, id: "1", mime: "audio/mpeg", extension: "mp3" }],
        })
      })
      await page.mountDownloader(entry)
      await pasteSample(page)
      const selected = () =>
        page.document.querySelector("input:checked")?.closest("label")?.textContent ?? ""
      const isAudio = entry === "audio" || entry === "mp3"
      const expected = {
        home: "mp4",
        video: "mp4",
        mp4: "mp4",
        webm: "webm",
        audio: "m4a",
        mp3: "mp3",
      }
      assert.ok(selected().includes(expected[entry]), selected())
      const other = Array.from<HTMLButtonElement>(page.document.querySelectorAll("button")).find(
        (b) => b.textContent === (isAudio ? "Video" : "Audio")
      )!
      await act(async () => other.click())
      assert.ok(
        selected().includes(isAudio ? "720p" : messages.MediaDownloader.unknownSize),
        selected()
      )
      assert.match(page.document.body.textContent!, /3 free downloads left today/)
      assert.equal(parses, 1)
    }
  )
}
