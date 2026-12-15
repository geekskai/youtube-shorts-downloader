import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { NextRequest } from "next/server"
import { api } from "../lib/media/http"
import {
  createMediaClient,
  downloadLabel,
  shareLabel,
  retryDelay,
  errorCode,
  loadQuota,
  request,
} from "../components/downloader/shared"

test("two simultaneous bootstraps share the signed cookie and reject a replaced identity", async (t) => {
  const before = process.env.MEDIA_COOKIE_SECRET
  process.env.MEDIA_COOKIE_SECRET = "fixture-secret-not-used-in-production"
  const original = Object.getOwnPropertyDescriptor(navigator, "locks")
  t.after(() => {
    if (before === undefined) delete process.env.MEDIA_COOKIE_SECRET
    else process.env.MEDIA_COOKIE_SECRET = before
    if (original) Object.defineProperty(navigator, "locks", original)
    else Reflect.deleteProperty(navigator, "locks")
  })
  // Model Web Locks' per-origin FIFO and a browser accepting cookies only
  // after a response. Without the lock, both callers enter with no cookie.
  let queue = Promise.resolve()
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: {
      request: (key: string, run: () => Promise<unknown>) => {
        assert.equal(key, "media-bootstrap")
        const pending = queue.then(run)
        queue = pending.then(() => {})
        return pending
      },
    },
  })
  const owners = new Set<string>()
  let cookie = "",
    minted = 0
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (cookie) headers.set("cookie", cookie)
    const req = new NextRequest("https://example.invalid" + path, { headers, method: init.method })
    const response = await api(
      req,
      async (owner) => {
        owners.add(owner)
        return {
          quota: { limit: 3, remaining: 3, used: 0, pending: 0, resetAt: Date.now() + 86400000 },
          tasks: [],
        }
      },
      path.endsWith("/quota")
    )
    const value = response.headers.get("set-cookie")
    if (value) {
      minted++
      cookie = value.split(";")[0]
    }
    return response
  })
  await Promise.all([loadQuota(), loadQuota()])
  assert.equal(owners.size, 1)
  assert.equal(minted, 1)
  const other = await api(new NextRequest("https://example.invalid"), async () => ({}), true)
  cookie = other.headers.get("set-cookie")!.split(";")[0]
  await assert.rejects(request("downloads", { body: {} }), /conflict/)
  assert.equal(owners.size, 1)
})

test("transport, timeout, malformed response and service errors have safe diagnostics", async (t) => {
  const warning = t.mock.method(console, "warn", () => {})
  const secret = "private-signed-url"
  const fetchMock = t.mock.method(globalThis, "fetch", async () => new Response("<html>" + secret))
  const read = () => request("quota").catch((e: unknown) => errorCode(e, "quota"))
  assert.equal(await read(), "invalid_response")
  fetchMock.mock.mockImplementation(async () => Response.json({ error: secret }, { status: 502 }))
  assert.equal(await read(), "invalid_response")
  fetchMock.mock.mockImplementation(async () => Response.json({}))
  assert.equal(await read(), "invalid_response")
  fetchMock.mock.mockImplementation(async () => {
    throw new DOMException(secret, "TimeoutError")
  })
  assert.equal(await read(), "timeout")
  fetchMock.mock.mockImplementation(async () => {
    throw new TypeError(secret)
  })
  assert.equal(await read(), "offline")
  assert.equal(errorCode(new Error(secret), "file"), "service")
  assert.equal(warning.mock.callCount(), 6)
  assert.ok(!JSON.stringify(warning.mock.calls.map((c) => c.arguments)).includes(secret))
})

test("button labels prioritize cooldown, reuse, transfer cancellation and ready sharing", () => {
  assert.equal(downloadLabel(2, true, true), "retryIn")
  assert.equal(downloadLabel(0, true, true), "resume")
  assert.equal(downloadLabel(0, false, true), "download")
  assert.equal(downloadLabel(0, false, false), "select")
  assert.equal(shareLabel(true, true, true), "share")
  assert.equal(shareLabel(false, true, true), "cancel")
  assert.equal(shareLabel(false, false, true), "prepareShare")
  assert.equal(shareLabel(false, false, false), "preview")
  assert.deepEqual([0, 1, 2, 3, 4].map(retryDelay), [0, 3000, 5000, 10000, 10000])
})

const allowance = { limit: 3, used: 0, pending: 0, remaining: 3, resetAt: Date.now() + 86400000 }

// Separate clients model tabs sharing only an HttpOnly cookie. Exercise the
// real session boundary without touching the database or a provider.
function restrictedBrowser(t: TestContext) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "window")
  const locks = Object.getOwnPropertyDescriptor(navigator, "locks")
  const secret = process.env.MEDIA_COOKIE_SECRET
  process.env.MEDIA_COOKIE_SECRET = "offline-test-session-secret-123456789"
  const state = {
    cookie: "",
    acceptCookies: false,
    minted: 0,
    created: 0,
    reads: 0,
    fault: "getItem",
  }
  let value: { id: string; expiresAt: number } | undefined
  const fail = (op: string) => {
    if (state.fault === op) throw new DOMException("storage blocked", "QuotaExceededError")
  }
  // A read/write IDB transaction serializes read + claim across tabs.
  // Run each request in a microtask so the test can suspend an owner.
  const database = {
    close() {},
    transaction() {
      const tx = {
        oncomplete: () => {},
        onabort: () => {},
        objectStore: () => ({
          get() {
            const read = { result: undefined as typeof value, onsuccess: () => {} }
            queueMicrotask(() => {
              if (state.fault === "getItem") {
                tx.onabort()
                return
              }
              read.result = value
              read.onsuccess()
              tx.oncomplete()
            })
            return read
          },
          put(next: NonNullable<typeof value>) {
            fail("setItem")
            value = next
          },
          delete() {
            fail("removeItem")
            value = undefined
          },
        }),
      }
      return tx
    },
  }
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined })
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      get indexedDB() {
        fail("access")
        return {
          open() {
            const request = { result: database, onsuccess: () => {} }
            queueMicrotask(() => request.onsuccess())
            return request
          },
        }
      },
    },
  })
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "window", original)
    else Reflect.deleteProperty(globalThis, "window")
    if (locks) Object.defineProperty(navigator, "locks", locks)
    else Reflect.deleteProperty(navigator, "locks")
    if (secret === undefined) delete process.env.MEDIA_COOKIE_SECRET
    else process.env.MEDIA_COOKIE_SECRET = secret
  })
  const newCookie = async () => {
    const res = await api(new NextRequest("https://example.invalid"), async () => ({}), true)
    state.cookie = res.headers.get("set-cookie")!.split(";")[0]
  }
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    const headers = new Headers(init.headers)
    if (state.cookie) headers.set("cookie", state.cookie)
    const req = new NextRequest("https://example.invalid" + path, { headers, method: init.method })
    const res = await api(
      req,
      async () => {
        if (req.method === "POST") {
          state.created++
          return {
            quota: { ...allowance, pending: 1, remaining: 2 },
            task: {
              downloadId: JSON.parse(String(init.body)).requestId,
              videoId: "abcdefghijk",
              status: "creating",
              createdAt: Date.now(),
              expiresAt: Date.now() + 600000,
              retryAfterMs: 3000,
              format: {
                id: "0",
                type: "audio",
                mime: "audio/mpeg",
                extension: "mp3",
                quality: "128 kbps",
                bitrate: 128,
                size: null,
                hasAudio: null,
              },
            },
          }
        }
        state.reads++
        return { quota: allowance, tasks: [] }
      },
      req.nextUrl.pathname.endsWith("/quota")
    )
    if (res.headers.has("set-cookie")) {
      state.minted++
      if (state.acceptCookies) state.cookie = res.headers.get("set-cookie")!.split(";")[0]
    }
    return res
  })
  return { state, newCookie }
}

test("R10: storage access, read, write and cleanup failures never replay a quota load", async (t) => {
  const { state, newCookie } = restrictedBrowser(t)
  await newCookie()
  for (const fault of ["access", "getItem", "setItem", "removeItem"]) {
    state.fault = fault
    const snapshot = await createMediaClient().loadQuota()
    assert.deepEqual(snapshot.quota, allowance)
  }
  assert.equal(state.reads, 4)
  assert.equal(state.created, 0)
  assert.equal(state.minted, 0)
})

test("R11: uncoordinated first visits cannot mint competing identities or create with stale cookies", async (t) => {
  const { state, newCookie } = restrictedBrowser(t)
  state.fault = "access"
  const tabs = [createMediaClient(), createMediaClient()]
  await Promise.all(tabs.map((tab) => assert.rejects(tab.loadQuota(), /conflict/)))
  await assert.rejects(tabs[0].request("downloads", { body: {} }), /conflict/)
  assert.equal(state.created, 0)
  assert.equal(state.minted, 0)
  await newCookie()
  await Promise.all(tabs.map((tab) => tab.loadQuota()))
  assert.equal(state.reads, 2)
  const body = {
    requestId: crypto.randomUUID(),
    parseId: crypto.randomUUID(),
    type: "audio",
    formatId: "0",
  }
  await tabs[0].request("downloads", { body })
  assert.equal(state.created, 1)
  await newCookie()
  await assert.rejects(tabs[0].request("downloads", { body }), /conflict/)
  state.cookie = ""
  await assert.rejects(tabs[1].request("downloads", { body }), /conflict/)
  assert.equal(state.created, 1, "only the verified identity reached the handler")
  assert.equal(state.minted, 0)
})

test("R13: reject insecure or credential-bearing file links before rendering", async (t) => {
  const client = createMediaClient()
  let url: string
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ url, expiresAt: Date.now() + 60000 })
  )
  const path = "downloads/" + crypto.randomUUID() + "/file"
  for (url of ["http://example.invalid/file", "https://user@example.invalid/file", "not a URL"]) {
    await assert.rejects(client.request(path), /invalid_response/)
  }
  assert.ok(mock.mock.calls.every((c) => c.arguments[0] === "/api/media/" + path))
})

test("R14: quota schema rejects malformed counters and accepts merged historical overuse", async (t) => {
  const client = createMediaClient()
  let data: unknown
  const mock = t.mock.method(globalThis, "fetch", async () =>
    Response.json({ quota: data, tasks: [] }, { headers: { "x-media-session": "a".repeat(64) } })
  )
  for (const invalid of [
    { limit: undefined },
    { used: -1 },
    { pending: "0" },
    { remaining: 1 },
    { resetAt: -1 },
    { resetAt: Date.now() - 1000 },
    { resetAt: Date.now() + 2 ** 31 + 60000 },
    { limit: 3.5 },
  ]) {
    data = { ...allowance, ...invalid }
    await assert.rejects(client.request("quota"), /invalid_response/)
  }
  data = { ...allowance, limit: 5, used: 7, remaining: 0 }
  await client.request("quota")
  assert.ok(mock.mock.calls.every((c) => c.arguments[0] === "/api/media/quota"))
})

test("R22: a suspended tab cannot bootstrap under a nearly expired lease", async (t) => {
  const { state } = restrictedBrowser(t)
  state.fault = ""
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() })
  const first = createMediaClient()
  const pending = first.loadQuota()
  t.mock.timers.tick(35990)
  await assert.rejects(pending, /conflict|timeout/)
  assert.equal(state.minted, 0)
  const other = createMediaClient()
  const second = other.loadQuota()
  t.mock.timers.tick(50)
  // This simulated browser discards Set-Cookie. No tab can adopt the unconfirmed tag.
  await assert.rejects(second, /conflict/)
  assert.equal(state.minted, 1)
  await assert.rejects(other.request("downloads", { body: {} }), /conflict/)
  assert.equal(state.created, 0)
})

test("R37: overlapping first visits without Web Locks have one issuer and one confirmed cookie", async (t) => {
  const { state } = restrictedBrowser(t)
  state.acceptCookies = true
  state.fault = ""
  const tabs = [createMediaClient(), createMediaClient()]
  const original = globalThis.fetch
  let unconfirmed = 0
  t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
    if (!state.cookie && !new Headers(init.headers).has("x-media-existing")) {
      unconfirmed++
      // Keep the winner in flight while the other tab attempts to enter.
      await new Promise((resolve) => setTimeout(resolve, 75))
    }
    return original(path, init)
  })
  await Promise.all(tabs.map((tab) => tab.loadQuota()))
  assert.equal(unconfirmed, 1)
  assert.equal(state.minted, 1)
  assert.ok(state.cookie)
  assert.equal(state.reads, 3)
})

test("R54: media logs identify the operation without request secrets or download IDs", async (t) => {
  const logs: unknown[][] = []
  t.mock.method(console, "warn", (...args: unknown[]) => logs.push(args))
  t.mock.method(console, "error", (...args: unknown[]) => logs.push(args))
  const request = new NextRequest(
    "https://example.invalid/api/media/downloads/private-id/file?signature=secret",
    {
      headers: { authorization: "Bearer private-token", "sec-fetch-site": "cross-site" },
    }
  )
  const response = await api(request, async () => assert.fail("cross-site request must stop"))
  assert.equal(response.status, 403)
  assert.deepEqual(logs, [
    ["[media] request failed", { operation: "file", code: "restricted", status: 403 }],
  ])
})
