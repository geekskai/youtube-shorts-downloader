import { test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { startDownload, checkTask, getFile, readQuota } from "../lib/media/tasks"
import { readAccount, saveParse, settleBudget, reserveBudget } from "../lib/media/store"
import { normalizeMedia } from "../lib/media/lumox"

const videoId = "abcdefghijk"
const media = {
  ...normalizeMedia(
    {
      video_id: videoId,
      is_live: false,
      kind: "video",
      videos: [{ id: "18", quality: "360p", mime: "video/mp4" }],
    },
    videoId
  ),
  parseId: randomUUID(),
}

// Intercept every fetch, including Redis. These acceptance tests never send a
// paid request. The mock models CAS, NX and a reply lost after a successful write.
async function fixture(t: TestContext) {
  const owner = randomUUID()
  const input = {
    requestId: randomUUID(),
    parseId: media.parseId,
    formatId: "18",
    type: "video" as const,
  }
  const env = {
    LUMOX_API_KEY: "test-only",
    LUMOX_DAILY_CREDITS: "100",
    UPSTASH_REDIS_REST_URL: "https://redis.invalid",
    UPSTASH_REDIS_REST_TOKEN: "test-only",
  }
  for (const [key, value] of Object.entries(env)) {
    const old = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (old === undefined) delete process.env[key]
      else process.env[key] = old
    })
  }
  const state = {
    posts: 0,
    history: 0,
    charges: 0,
    writeFailures: 0,
    lostReply: false,
    mime: "video/mp4",
    historyMime: "video/mp4",
    historyId: 42,
    header: "1",
    body: 1,
    settlementTimeout: false,
  }
  const values = new Map<string, string>()
  function redis(args: string[]) {
    const [cmd, key, count, target, prev, next] = args
    if (cmd === "GET") return values.get(key) ?? null
    if (cmd === "SET") {
      values.set(key, count)
      return "OK"
    }
    assert.equal(cmd, "EVAL")
    if (target.startsWith("media:rate:")) return 0
    if (target.startsWith("media:user:")) {
      if ((values.get(target) ?? "") !== prev) return 0
      const charged = next.includes('"recordId"')
      if (charged && state.writeFailures > 0) {
        state.writeFailures--
        throw new Error("CAS unavailable")
      }
      values.set(target, next)
      if (charged && state.lostReply) {
        state.lostReply = false
        throw new Error("CAS response lost")
      }
      return 1
    }
    assert.ok(target.startsWith("media:credits:"))
    if (Number(count) === 1) {
      if (state.charges + Number(next) > Number(prev)) return 0
      state.charges += Number(next)
      return 1
    }
    if (values.has(prev)) return 0
    values.set(prev, next)
    state.charges += Number(next) - Number(args[6])
    if (state.settlementTimeout) {
      state.settlementTimeout = false
      throw new Error("settlement response lost")
    }
    return state.charges
  }
  const file = "https://example.invalid/asset"
  t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
    if (url === env.UPSTASH_REDIS_REST_URL)
      return Response.json({ result: redis(JSON.parse(String(options.body))) })
    const ok = (data: unknown) => Response.json({ code: 200, data })
    if (url.endsWith("/42/probe")) return ok({ ready: true })
    if (url.includes("/records?")) {
      state.history++
      return ok({
        list: [
          {
            id: state.historyId,
            video_id: videoId,
            resource_type: "video",
            quality_id: "18",
            created_at: new Date().toISOString(),
            mime: state.historyMime,
            status: 1,
            file_url: file,
            credits: state.body,
          },
        ],
      })
    }
    assert.ok(url.endsWith("/download"))
    assert.equal(options.method, "POST")
    state.posts++
    return Response.json(
      {
        code: 200,
        data: {
          video_id: videoId,
          record_id: 42,
          type: "video",
          quality_id: "18",
          mime: state.mime,
          credits_cost: state.body,
          file,
        },
      },
      { headers: { "x-lumox-cost": state.header } }
    )
  })
  let now = Date.parse("2026-12-15T12:00:00Z")
  t.mock.method(Date, "now", () => now)
  await saveParse(owner, { media, url: "https://www.youtube.com/watch?v=" + videoId })
  return {
    owner,
    input,
    state,
    advance: (seconds: number) => {
      now += seconds * 1000
    },
    start: (id: string = input.requestId) => startDownload(owner, { ...input, requestId: id }),
    check: () => checkTask(owner, input.requestId),
    file: () => getFile(owner, input.requestId),
  }
}

test("original and alias cannot spend again after link and task cleanup", async (t) => {
  const { owner, input, state, advance, start, check } = await fixture(t)
  const alias = randomUUID()
  await start()
  assert.equal((await start(alias)).task.downloadId, input.requestId)
  await check()
  advance(660)
  assert.equal((await start(alias)).task.status, "expired")
  advance(600)
  await assert.rejects(start(), /expired/)
  await assert.rejects(start(alias), /expired/)
  assert.equal(state.posts, 1)
  assert.equal(state.charges, 1)
  assert.equal((await readQuota(owner)).quota.used, 1)
  assert.equal((await start(randomUUID())).reused, false)
  assert.equal(state.posts, 2)
})

test("a MIME mismatch retains the charge and recovers only the owned record", async (t) => {
  const { state, start, advance, check, file } = await fixture(t)
  state.mime = "audio/mp4"
  state.historyId = 43
  assert.equal((await start()).task.status, "reconciling")
  assert.equal(state.charges, 1)
  advance(6)
  assert.equal((await check()).task.status, "reconciling")
  await assert.rejects(file(), /pending/)
  state.historyId = 42
  advance(16)
  assert.equal((await check()).task.status, "preparing")
  advance(4)
  assert.equal((await check()).task.status, "ready")
  assert.equal(state.history, 2)
  assert.equal(state.posts, 1)
  assert.equal(state.charges, 1)
})

test("confirmed wrong file releases the user slot but retains actual spend", async (t) => {
  const { state, start, advance, check, file } = await fixture(t)
  state.mime = state.historyMime = "audio/mp4"
  await start()
  advance(6)
  const result = await check()
  assert.equal(result.task.status, "failed")
  assert.equal(result.quota.remaining, 3)
  await assert.rejects(file())
  assert.equal(state.charges, 1)
})

test("transient storage faults and lost replies retry writes only", async (t) => {
  const { state, start, check } = await fixture(t)
  state.writeFailures = 1
  state.lostReply = true
  state.settlementTimeout = true
  assert.equal((await start()).task.status, "preparing")
  assert.equal((await check()).quota.used, 1)
  assert.equal(state.posts, 1)
  assert.equal(state.charges, 1)
})

test("receipt recovers a paid creation after exhausting account writes", async (t) => {
  const { state, start, check, advance } = await fixture(t)
  state.writeFailures = 3
  await assert.rejects(start(), /unknown/)
  assert.equal((await start()).reused, true)
  advance(36)
  assert.equal((await check()).task.status, "preparing")
  advance(6)
  assert.equal((await check()).quota.used, 1)
  assert.equal(state.history, 1)
  assert.equal(state.posts, 1)
  assert.equal(state.charges, 1)
})

test("discounted gateway charge wins and a conflict remains auditable", async (t) => {
  const { state, owner, start } = await fixture(t)
  state.body = 10
  const warnings = t.mock.method(console, "warn", () => {})
  await start()
  const [task] = (await readAccount(owner)).tasks
  assert.equal(state.charges, 1)
  assert.equal(task.cost, 1)
  assert.equal(task.reported, 10)
  assert.ok(warnings.mock.calls.some((c) => String(c.arguments[0]).includes("billing mismatch")))
})

test("malformed fee header uses validated body, never a zero from coercion", async (t) => {
  const { state, start } = await fixture(t)
  state.header = ""
  state.body = 3
  await start()
  assert.equal(state.charges, 3)
})

test("VIP settlement is idempotent and reserves the full maximum at the boundary", async (t) => {
  const { owner, state, input } = await fixture(t)
  process.env.LUMOX_DAILY_CREDITS = "10"
  const key = await reserveBudget()
  await Promise.all([1, 1, 1].map((cost) => settleBudget(key, owner, input.requestId, cost)))
  assert.equal(state.charges, 1)
  await assert.rejects(reserveBudget(), /service/)
  process.env.LUMOX_DAILY_CREDITS = "11"
  const attempts = await Promise.allSettled([reserveBudget(), reserveBudget()])
  assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1)
  assert.equal(state.charges, 11)
})
