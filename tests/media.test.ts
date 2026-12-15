import test from "node:test"
import assert from "node:assert/strict"
import {
  canonicalUrl,
  compactFormats,
  preferredFormat,
  tooLarge,
  MAX_FILE_BYTES,
} from "../lib/media/formats"
import {
  downloadFileWithProgress,
  type Transfer,
} from "../components/downloader/downloadFileWithProgress"
import {
  createFile,
  IncompleteRecord,
  matchesFormat,
  normalizeMedia,
  probe,
} from "../lib/media/lumox"
import { reserve, quota, confirmReady, type Account } from "../lib/media/tasks"
import { LINK_TTL_MS, pollingDelay } from "../lib/media/task"
import { existsSync, readFileSync } from "node:fs"
import { locales } from "../app/i18n/routing"
import { lumoxError, publicFailures } from "../lib/media/errors"

const id = "abcdefghijk"
const url = "https://www.youtube.com/watch?v=" + id
const videos = [1440, 1080, 720, 480].map((height) => ({
  id: height,
  mime: "video/mp4; codecs=avc1",
  quality: height + "p",
  size: height * 1000,
}))
const audios = [{ id: 0, mime: "audio/mp4", quality: "128kbps", bitrate: 128 }]
const data = {
  video_id: id,
  kind: "video",
  title: "Example",
  duration_sec: "48",
  is_live: false,
  videos,
  audios,
}
const media = { ...normalizeMedia(data, id), parseId: "p" }
const choice = { videoId: id, url, format: media.videos[0], type: media.kind }
const start = Date.parse("2026-12-15T23:59:55Z")
const ledger = (): Account => ({ used: {}, tasks: [] })

test("supported input becomes a canonical provider URL, preserving Shorts", () => {
  for (const value of [
    url,
    "youtu.be/" + id + "?si=tracking",
    "m.youtube.com/watch?v=" + id,
    "youtube.com/embed/" + id,
  ]) {
    assert.equal(canonicalUrl(value)?.url, url)
  }
  for (const value of [id, "youtube.com/shorts/" + id])
    assert.equal(canonicalUrl(value)?.url, "https://www.youtube.com/shorts/" + id)
  assert.equal(canonicalUrl("https://example.com/watch?v=" + id), null)
})

test("zero ID, absent track metadata, missing formats and size boundary", () => {
  assert.equal(media.audios[0].id, "0")
  assert.equal(media.videos[0].hasAudio, null)
  assert.equal(media.durationSeconds, 48)
  const unknown = normalizeMedia({ ...data, audios: [{ ...audios[0], size: 0, bitrate: 0 }] }, id)
  assert.equal(unknown.audios[0].size, null)
  assert.equal(unknown.audios[0].bitrate, null)
  assert.equal(tooLarge({ ...choice.format, size: MAX_FILE_BYTES }), false)
  assert.equal(tooLarge({ ...choice.format, size: MAX_FILE_BYTES + 1 }), true)
  assert.equal(normalizeMedia({ ...data, videos: [], audios: null }, id).audios.length, 0)
  assert.throws(() => normalizeMedia(data, "bbbbbbbbbbb"))
})

test("real Lumox MIME variants, bitrate units and missing video container", () => {
  const result = normalizeMedia(
    {
      ...data,
      videos: [{ id: "1080p", quality: "1080p", mime: "", size: 292480667 }, videos[2]],
      audios: [
        { id: 0, quality: null, bitrate: 64000, size: 0, mime: "audio/mp4" },
        { id: "140", quality: "Unknown", bitrate: 129000, mime: "audio/mp4" },
      ],
    },
    id
  )
  assert.deepEqual(
    result.videos.map((f) => f.id),
    ["720"]
  )
  assert.equal(result.audios[0].id, "0")
  assert.equal(result.audios[0].quality, "64 kbps")
  assert.equal(result.audios[1].bitrate, 129)
  assert.equal(matchesFormat('video\\/mp4; codecs="avc1.4D400C', result.videos[0]), true)
  assert.equal(matchesFormat('audio\\/m4a; codecs="avc1.4D400C', result.audios[1]), true)
  assert.equal(matchesFormat("audio/m4a", result.videos[0]), false)
  assert.equal(matchesFormat("video/webm", { ...result.audios[0], extension: "webm" }), false)
})

test("phone and desktop quality defaults do not mislabel MP3 or WebM", () => {
  assert.equal(preferredFormat("home", "video", media.videos, true)?.id, "720")
  assert.equal(preferredFormat("video", "video", media.videos, false)?.id, "1080")
  assert.equal(preferredFormat("mp4", "video", media.videos.slice(3), true)?.id, "480")
  assert.equal(preferredFormat("webm", "video", media.videos, false), undefined)
  assert.equal(preferredFormat("mp3", "audio", media.audios, false), undefined)
  assert.equal(preferredFormat("audio", "audio", media.audios, false)?.extension, "m4a")
})

test("three combined reservations, same task at zero balance, one settlement across midnight", () => {
  const a = ledger()
  reserve(a, choice, media, "a", start)
  reserve(a, { ...choice, format: media.audios[0], type: "audio" }, media, "b", start)
  reserve(a, { ...choice, format: media.videos[1] }, media, "c", start)
  assert.equal(quota(a, start).remaining, 0)
  assert.equal(reserve(a, choice, media, "other-tab", start).task.downloadId, "a")
  assert.throws(
    () => reserve(a, { ...choice, format: media.videos[2] }, media, "d", start),
    /limit/
  )
  const first = a.tasks[0]
  first.file = "https://example.org/f"
  confirmReady(a, first, start + 6000)
  confirmReady(a, first, start + 7000)
  assert.equal(a.used["2026-12-15"], 1)
  assert.equal(first.readyAt, start + 6000)
  assert.equal(quota(a, start + 7000).remaining, 3)
  assert.equal(reserve(a, choice, media, "reload", start + 7000).reused, true)
  assert.equal(reserve(a, choice, media, "renew", start + LINK_TTL_MS).reused, false)
})

test("oversized formats cannot displace selected and HD formats", () => {
  const items = [{ ...choice.format, id: "4k", size: MAX_FILE_BYTES + 1 }, ...media.videos]
  assert.deepEqual(
    compactFormats(items, media.videos[3]).map((item) => item.id),
    ["480", "1080", "720"]
  )
  assert.equal(items[0].id, "4k")
})

test("share progress follows measured bytes and withholds completion for corrupt responses", async (t) => {
  const format = media.videos[0]
  const bytes = new Uint8Array([0, 1, 2, 3])
  const createResponse = (length?: number, body: BodyInit = bytes) =>
    new Response(body, {
      headers: {
        "Content-Type": format.mime,
        ...(length ? { "Content-Length": String(length) } : {}),
      },
    })
  const calls = t.mock.method(globalThis, "fetch", async () => createResponse(4))
  const progress: Transfer[] = []
  const read = () =>
    downloadFileWithProgress(
      "https://example.invalid/file",
      format,
      new AbortController().signal,
      (value) => progress.push(value)
    )
  assert.equal((await read()).size, 4)
  assert.deepEqual(
    progress.map((p) => p.percent),
    [99, 100]
  )
  calls.mock.mockImplementation(async () => createResponse())
  progress.length = 0
  await read()
  assert.equal(progress[0].loaded, 4)
  assert.equal(progress[0].percent, undefined)
  for (const result of [
    createResponse(5),
    createResponse(1),
    createResponse(undefined, "<html>"),
    new Response("bad"),
  ]) {
    calls.mock.mockImplementation(async () => result)
    progress.length = 0
    await assert.rejects(read, /invalid_file/)
    assert.equal(
      progress.some((p) => p.percent === 100),
      false
    )
  }
})

test("cancelling a preview stops reading without reporting completion", async (t) => {
  const controller = new AbortController()
  const reports: Transfer[] = []
  let cancelled = false
  const stream = new ReadableStream({
    pull(out) {
      out.enqueue(new Uint8Array(16))
    },
    cancel() {
      cancelled = true
    },
  })
  t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(stream, { headers: { "Content-Type": choice.format.mime } })
  )
  await assert.rejects(
    downloadFileWithProgress(
      "https://example.invalid/test",
      choice.format,
      controller.signal,
      (value) => {
        reports.push(value)
        controller.abort()
      }
    ),
    { name: "AbortError" }
  )
  assert.equal(cancelled, true)
  assert.equal(reports.length, 1)
  assert.equal(reports[0].percent, undefined)
})

test("failed and expired tasks release holds, unknown results stay reserved", () => {
  const a = ledger()
  reserve(a, choice, media, "a", start)
  a.tasks[0].status = "reconciling"
  assert.equal(quota(a, start).pending, 1)
  assert.equal(quota(a, start + LINK_TTL_MS).pending, 0)
  a.tasks[0].status = "failed"
  assert.equal(quota(a, start).remaining, 3)
})

test("probe cadence and provider-specific recovery", () => {
  assert.equal(pollingDelay(29999), 3000)
  assert.equal(pollingDelay(30000), 5000)
  assert.equal(lumoxError(42900, 8000).retryAfterMs, 8000)
  assert.equal(lumoxError(40404, 0).retryAfterMs, 0)
  assert.equal(lumoxError(40020, 0).code, "service")
})

test("Lumox receives audio ID zero, reports the actual cost and never retries a lost POST", async (t) => {
  const before = process.env.LUMOX_API_KEY
  try {
    process.env.LUMOX_API_KEY = "offline-test"
    const audio = { ...choice, type: "audio" as const, format: media.audios[0] }
    const record = {
      record_id: 15,
      type: "audio",
      video_id: id,
      quality_id: 0,
      mime: "audio/mp4",
      credits_cost: 1,
      file: "https://example.invalid/audio",
    }
    const calls = t.mock.method(
      globalThis,
      "fetch",
      async (endpoint: string, options: RequestInit) => {
        if (options.method === "GET") {
          assert.ok(endpoint.endsWith("/download/15/probe"))
          return Response.json({ code: 200, data: { ready: false } })
        }
        assert.deepEqual(JSON.parse(String(options.body)), { url, type: "audio", quality_id: "0" })
        return Response.json({ code: 200, data: record })
      }
    )
    assert.deepEqual(await createFile(audio), { recordId: "15", url: record.file, cost: 1 })
    assert.equal(await probe("15"), false)
    calls.mock.mockImplementation(async () =>
      Response.json({ code: 200, data: { ...record, file: null } })
    )
    await assert.rejects(createFile(audio), IncompleteRecord)
    calls.mock.mockImplementation(async () => {
      throw new Error("Lost response")
    })
    await assert.rejects(createFile(audio), /unknown/)
    assert.equal(calls.mock.callCount(), 4)
  } finally {
    if (before === undefined) delete process.env.LUMOX_API_KEY
    else process.env.LUMOX_API_KEY = before
  }
})

test("R71: an unknown or encoded length never reports a percentage, even after validation", async (t) => {
  for (const headers of [{}, { "content-encoding": "gzip", "content-length": "12" }]) {
    const mock = t.mock.method(
      globalThis,
      "fetch",
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": choice.format.mime, ...headers } as HeadersInit,
        })
    )
    const progress: Transfer[] = []
    await downloadFileWithProgress(
      "https://example.invalid/test",
      choice.format,
      new AbortController().signal,
      (value) => progress.push(value)
    )
    assert.ok(progress.every((p) => p.percent === undefined && p.total === undefined))
    assert.equal(progress.at(-1)?.loaded, 3)
    mock.mock.restore()
  }
})

test("R79: every enabled locale covers downloader labels, placeholders and public failures", () => {
  // Check the shipped files so adding a route without translations breaks CI.
  function catalog(locale: string) {
    const { MediaDownloader: messages } = JSON.parse(
      readFileSync("messages/" + locale + ".json", "utf8")
    )
    for (const error of publicFailures) assert.ok(messages.errors[error]?.trim(), error)
    const { errors, ...labels } = messages
    return Object.fromEntries(
      Object.entries({
        ...labels,
        ...Object.fromEntries(Object.entries(errors).map(([key, text]) => ["errors." + key, text])),
      }).map(([key, value]) => {
        assert.ok(typeof value === "string" && value.trim(), key)
        return [key, value.match(/\{[a-zA-Z]+(?=[,}])/g)?.sort() ?? []]
      })
    )
  }
  const expected = catalog("en")
  for (const locale of locales) assert.deepEqual(catalog(locale), expected)
})

test("R82: the V3 plan indexes delivery, pending checks and all six-entry requirements", () => {
  const planName = "ITERATION_PLAN_V3.0.md"
  const plan = readFileSync(planName, "utf8")
  for (const readme of ["README.md", "README-CN.md"]) {
    assert.ok(readFileSync(readme, "utf8").includes("](./" + planName + ")"))
  }
  for (const status of ["已开发", "TODO 开发", "TODO 验收"]) assert.ok(plan.includes(status))
  for (const [prefix, count] of [
    ["A", 8],
    ["M", 11],
    ["T", 12],
    ["P", 16],
  ] as const) {
    for (let index = 1; index <= count; index++) {
      const id = prefix + String(index).padStart(2, "0")
      assert.ok(plan.includes(id), id)
    }
  }
  // A fresh checkout must not need a local copy of the superseded plan.
  assert.ok(!plan.includes("](./ITERATION_PLAN_V2.1.md"))
  for (const [, link] of plan.matchAll(/\]\((\.[/][^)]+|#[^)]+)\)/g)) {
    if (link.startsWith("#")) assert.ok(plan.includes('<a id="' + link.slice(1) + '">'), link)
    else assert.ok(existsSync(link), link)
  }
})
