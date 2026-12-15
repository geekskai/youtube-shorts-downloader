import { test } from "node:test"
import assert from "node:assert/strict"
import { NextRequest } from "next/server"
import { api } from "../lib/media/http"
import {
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
    const req = new NextRequest("https://example.invalid" + path, { headers })
    const response = await api(
      req,
      async (owner) => {
        owners.add(owner)
        return { quota: { remaining: 3 }, tasks: [] }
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
  await assert.rejects(request("downloads", {}), /conflict/)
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
