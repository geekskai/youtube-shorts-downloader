import { describe, test, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { startDownload, checkTask, getFile, readQuota, restore } from "../lib/media/tasks"
import { cleanExpiredMedia, readAccount, saveParse, rateLimit, readParse } from "../lib/media/store"
import {
  recordOutcome,
  readReceipt,
  reconcileDownloads,
  applyConfirmedCost,
  claimDispatch,
  settlePending,
} from "../lib/media/provider"
import { GET as scan } from "../app/api/cron/download-reconcile/route"
import { dailySummary, observeProvider, reportPreviousDay } from "../lib/media/monitor"
import { normalizeMedia, parseMedia } from "../lib/media/lumox"

import { sql } from "drizzle-orm"
import { Client } from "@neondatabase/serverless"
import { getDb } from "../lib/db/client"
import {
  adjustments,
  budgets,
  operations,
  usage,
  requests,
  parses,
  tasks,
  rateEvents,
} from "../lib/db/schema"
import { GET as cleanup } from "../app/api/cron/cleanup/route"
import { resolveUnsettled, listCostReviews } from "../lib/media/review"
import { localPostgres } from "./postgres"

describe(
  "isolated PostgreSQL download ledger",
  {
    // Each test owns the same isolated database and injects transport faults.
    concurrency: false,
  },
  () => {
    localPostgres()

    test("R28: mandatory ledger suite uses a migrated private PostgreSQL database", async () => {
      const result = await getDb().execute(sql`select current_database() as name,
        inet_server_addr() is null as local_socket, to_regclass('provider_operations') as ledger`)
      assert.match(String(result.rows[0].name), /^media_test_[a-f0-9]{32}$/)
      assert.equal(result.rows[0].local_socket, true)
      assert.equal(result.rows[0].ledger, "provider_operations")
    })

    async function charges() {
      const rows = await getDb().select().from(budgets)
      return rows.reduce((sum, row) => sum + row.spent + row.reserved, 0)
    }

    const videoId = "abcdefghijk"
    const media = {
      ...normalizeMedia(
        {
          video_id: videoId,
          is_live: false,
          kind: "video",
          videos: Array.from({ length: 10 }, (_, i) => ({
            id: String(18 + i),
            quality: "360p",
            mime: "video/mp4",
          })),
          audios: [{ id: "0", bitrate: 128, mime: "audio/mp4" }],
        },
        videoId
      ),
      parseId: randomUUID(),
    }

    // Intercept every provider request. Only the database connection is real.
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
        LUMOX_MAX_CREATE_COST: "10",
        DOWNLOAD_CREATION_ENABLED: "true",
        CRON_SECRET: "test-only",
        MEDIA_ALERT_WEBHOOK_URL: "",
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
        alerts: [] as string[],
        alertFailure: false,
        balance: undefined as string | undefined,
        history: 0,
        probes: 0,
        beforeProbe: undefined as undefined | (() => Promise<void>),
        throttled: false,
        historyFailures: 0,
        lostPost: false,
        decline: false,
        errorCode: 0,
        noReceipt: false,
        ready: true,
        historyStatus: 1,
        historyPage: 1,
        historyFee: undefined as unknown,
        pages: [] as number[],
        badRow: false,
        dbSkew: 0,
        loseDispatch: false,
        rollbackDispatch: false,
        receiptFailures: 0,
        settlementFailures: 0,
        writeFailures: 0,
        lostReply: false,
        mime: "video/mp4",
        historyMime: "video/mp4",
        historyId: 42,
        header: "1",
        body: 1,
        settlementTimeout: false,
      }
      // Fail before SQL execution or after COMMIT reached Postgres. Retrying
      // these writes must never dispatch another billable provider request.
      const query = Client.prototype.query
      const lostCommit = new WeakSet<Client>()
      t.mock.method(
        Client.prototype,
        "query",
        async function (this: Client, request: any, ...args: any[]) {
          // Only the test driver controls PostgreSQL time. Moving the app clock
          // independently exercises workers with different system clocks.
          if (request.text?.includes("clock_timestamp()")) {
            request = {
              ...request,
              text: request.text.replaceAll(
                "clock_timestamp()",
                "to_timestamp(" + (now + state.dbSkew) + " / 1000.0)"
              ),
            }
          }
          const text = String(request.text ?? request).toLowerCase()
          if (
            state.historyFailures &&
            text.startsWith('update "provider_operations"') &&
            text.includes('"history_cost"')
          ) {
            state.historyFailures--
            // Pool queries release the connection through a callback. A
            // transaction instead awaits the driver's rejected promise.
            const failure = new Error("injected history write failure")
            const callback = args.at(-1)
            if (typeof callback === "function") return callback(failure)
            throw failure
          }
          if (text.startsWith('insert into "download_tasks"')) {
            if (state.rollbackDispatch) throw new Error("injected transaction rollback")
            if (state.loseDispatch) lostCommit.add(this)
          }
          if (text.startsWith('update "provider_daily_budgets"') && state.settlementFailures > 0) {
            state.settlementFailures--
            throw new Error("injected settlement failure")
          }
          if (
            text.startsWith('update "provider_operations"') &&
            text.includes("record_id") &&
            !text.includes("returning") &&
            state.receiptFailures > 0
          ) {
            state.receiptFailures--
            throw new Error("injected receipt failure")
          }
          if (text.startsWith('update "download_tasks"') && state.writeFailures > 0) {
            state.writeFailures--
            throw new Error("injected task write fault")
          }
          if (text.startsWith('update "download_tasks"') && state.lostReply) {
            lostCommit.add(this)
            state.lostReply = false
          }
          if (text.startsWith('update "provider_daily_budgets"') && state.settlementTimeout) {
            lostCommit.add(this)
            state.settlementTimeout = false
          }
          const result = await Reflect.apply(query, this, [request, ...args])
          if (text === "commit" && lostCommit.delete(this))
            throw new Error("lost commit acknowledgement")
          return result
        }
      )
      const file = "https://example.invalid/asset"
      t.mock.method(globalThis, "fetch", async (url: string, options: RequestInit) => {
        const ok = (data: unknown) => Response.json({ code: 200, data })
        if (url === "https://example.invalid/alerts") {
          state.alerts.push(String(options.body))
          if (state.alertFailure) throw new Error("simulated outage")
          return new Response(null, { status: 204 })
        }
        if (url.includes("/video/info?"))
          return state.errorCode
            ? Response.json({ code: state.errorCode })
            : ok({ video_id: videoId, is_live: false, kind: "video", videos: [], audios: [] })
        if (url.endsWith("/probe")) {
          state.probes++
          await state.beforeProbe?.()
          if (state.throttled)
            return Response.json({ code: 42900 }, { status: 429, headers: { "Retry-After": "5" } })
          return ok({ ready: state.ready })
        }
        if (url.includes("/records?")) {
          state.history++
          const page = Number(new URL(url).searchParams.get("page"))
          state.pages.push(page)
          if (page < state.historyPage) return ok({ list: Array(20).fill({ id: "bad" }) })
          return ok({
            list: [
              ...(state.badRow ? [{ id: null }] : []),
              {
                id: state.historyId,
                video_id: videoId,
                resource_type: "video",
                quality_id: "18",
                created_at: new Date().toISOString(),
                mime: state.historyMime,
                status: state.historyStatus,
                file_url: file,
                credits: state.historyFee ?? state.body,
              },
            ],
          })
        }
        assert.ok(url.endsWith("/download"))
        assert.equal(options.method, "POST")
        state.posts++
        if (state.lostPost) throw new Error("network timeout")
        if (state.decline)
          return Response.json({ code: 40001 }, { status: 400, headers: { "x-lumox-cost": "0" } })
        const body = JSON.parse(String(options.body))
        return Response.json(
          {
            code: state.errorCode || 200,
            data: {
              video_id: videoId,
              record_id: state.noReceipt ? undefined : 41 + state.posts,
              type: body.type,
              quality_id: body.quality_id,
              mime: body.type === "audio" ? "audio/mp4" : state.mime,
              credits_cost: state.body,
              file,
            },
          },
          {
            status: state.errorCode ? 502 : 200,
            headers: {
              "x-lumox-cost": state.header,
              ...(state.balance !== undefined ? { "x-lumox-balance": state.balance } : {}),
            },
          }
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

    // A history lookup can resolve the budget, but cannot adjudicate a conflict.
    for (const [label, amount, cron] of [
      ["R29", 2, true],
      ["R30", 0, false],
    ] as const) {
      test(label + ": conflicting receipt stays visible after history settlement", async (t) => {
        const { state, start, advance, check, owner, input } = await fixture(t)
        state.header = "0"
        state.errorCode = 50001
        await start()
        state.body = amount
        advance(6)
        if (cron) await reconcileDownloads()
        else assert.equal((await check()).task.status, "preparing")
        const { rows } = await listCostReviews()
        assert.equal(rows.length, 1)
        assert.deepEqual(
          [rows[0].header, rows[0].body, rows[0].initial, rows[0].net],
          [0, 1, amount, amount]
        )
        assert.equal(await charges(), amount)
        await applyConfirmedCost(proof(owner, input.requestId))
        assert.equal((await listCostReviews()).rows.length, 0)
        assert.equal(await charges(), 1)
        assert.equal(state.posts, 1)
      })
    }

    test("R31: ambiguous POST plus a failed write keeps the original operation recoverable", async (t) => {
      const { state, start, advance, check, owner } = await fixture(t)
      state.lostPost = true
      state.writeFailures = 3
      await assert.rejects(start(), /unknown/)
      advance(36)
      assert.equal((await check()).task.status, "reconciling")
      assert.equal((await start(randomUUID())).reused, true)
      assert.equal((await readQuota(owner)).quota.pending, 1)
      assert.equal(await charges(), 10)
      assert.equal(state.posts, 1)
    })

    test("R31: a transient state write only retries persistence of an unowned fee", async (t) => {
      const { state, start } = await fixture(t)
      state.noReceipt = true
      state.writeFailures = 1
      assert.equal((await start()).task.status, "reconciling")
      assert.equal((await listCostReviews()).rows[0].header, 1)
      assert.equal(state.posts, 1)
      assert.equal(await charges(), 10)
    })

    test("R33: absent credentials block new reservations without blocking reuse", async (t) => {
      const { state, start, owner } = await fixture(t)
      process.env.LUMOX_API_KEY = " "
      await assert.rejects(start(), /service/)
      assert.equal(state.posts, 0)
      assert.equal((await readQuota(owner)).quota.pending, 0)
      assert.equal((await getDb().select().from(operations)).length, 0)
      assert.equal(await charges(), 0)
      process.env.LUMOX_API_KEY = "offline"
      await start()
      delete process.env.LUMOX_API_KEY
      assert.equal((await start(randomUUID())).reused, true)
      assert.equal(state.posts, 1)
    })

    for (const fee of [-1, "bad", 1.5]) {
      test("R34: a failed owned record returns the user slot despite fee " + fee, async (t) => {
        const { state, start, advance, check } = await fixture(t)
        state.header = ""
        state.body = -1
        await start()
        state.historyStatus = 2
        state.historyFee = fee
        advance(6)
        const result = await check()
        assert.equal(result.task.status, "failed")
        assert.equal(result.quota.pending, 0)
        assert.equal(result.quota.used, 0)
        assert.equal((await listCostReviews()).rows.length, 1)
        assert.equal(await charges(), 10)
        assert.equal(state.posts, 1)
      })
    }
    test("R34: cron releases a failed file without assuming a refund when the browser closes", async (t) => {
      const { state, start, owner } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyStatus = 2
      await start()
      await reconcileDownloads()
      assert.equal((await readQuota(owner)).quota.pending, 0)
      assert.equal(await charges(), 10)
      assert.equal((await listCostReviews()).rows.length, 1)
      assert.equal(state.posts, 1)
    })

    for (const status of [1, 2]) {
      test(
        "R35: verified cost survives conflicting history for delivery status " + status,
        async (t) => {
          const { state, start, advance, check, owner, input } = await fixture(t)
          state.header = ""
          state.body = -1
          await start()
          await resolveUnsettled(proof(owner, input.requestId))
          state.historyStatus = status
          state.body = 2
          advance(6)
          const result = await check()
          assert.equal(result.task.status, status === 1 ? "ready" : "failed")
          assert.equal(result.quota.pending, 0)
          assert.equal(result.quota.used, status === 1 ? 1 : 0)
          assert.equal(await charges(), 1)
          assert.equal((await listCostReviews()).rows.length, 1)
          assert.equal(state.posts, 1)
        }
      )
    }
    test("R36: missing fees never suppress a valid owned file or imply a free creation", async (t) => {
      const { state, start, advance, check, file } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyId = 43
      assert.equal((await start()).task.status, "preparing")
      advance(6)
      assert.equal((await check()).task.status, "ready")
      assert.equal((await file()).url, "https://example.invalid/asset")
      assert.equal((await check()).quota.used, 1)
      assert.equal(await charges(), 10)
      assert.equal((await listCostReviews()).rows.length, 1)
      assert.equal(state.probes, 1)
      assert.equal(state.posts, 1)
    })

    test("R40: the next cron scan continues at page four even after task cleanup", async (t) => {
      const { state, start, advance } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyPage = 4
      await start()
      state.body = 1
      await reconcileDownloads()
      assert.equal(await charges(), 10)
      await getDb().delete(tasks)
      advance(901)
      await Promise.all([reconcileDownloads(), reconcileDownloads()])
      assert.deepEqual(state.pages, [1, 2, 3, 4])
      assert.equal(await charges(), 1)
      assert.equal(state.posts, 1)
    })

    test("R41: foreground checks page in bounded batches and restart after the last short page", async (t) => {
      const { state, start, advance, check } = await fixture(t)
      state.mime = "audio/mp4"
      state.historyPage = 4
      state.historyId = 43
      await start()
      advance(6)
      await check()
      assert.deepEqual(state.pages, [1, 2, 3])
      advance(16)
      assert.equal((await check()).task.status, "reconciling")
      state.historyId = 42
      state.historyPage = 1
      advance(16)
      assert.equal((await check()).task.status, "preparing")
      assert.deepEqual(state.pages, [1, 2, 3, 4, 1])
      assert.equal(state.posts, 1)
    })

    test("R43: a cron MIME rejection blocks a later ready probe", async (t) => {
      const { state, start, check, file, advance } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyMime = "audio/mp4"
      state.historyFee = 1
      await start()
      await reconcileDownloads()
      advance(3)
      const result = await check()
      assert.equal(result.task.error, "invalid_format")
      assert.equal(result.quota.remaining, 3)
      assert.equal(state.probes, 0)
      await assert.rejects(file(), /expired/)
      assert.equal(state.posts, 1)
    })

    test("R44: a probe already in flight cannot undo cron rejection", async (t) => {
      const { state, start, check, file } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyMime = "audio/mp4"
      state.historyFee = 1
      await start()
      // Finish the background transaction after the probe lease but before its reply.
      state.beforeProbe = async () => {
        await reconcileDownloads()
      }
      const result = await check()
      assert.equal(state.probes, 1)
      assert.equal(result.task.status, "failed")
      assert.equal(result.quota.used, 0)
      assert.equal(result.quota.pending, 0)
      await assert.rejects(file(), /expired/)
      assert.equal(await charges(), 1)
    })

    test("R45: rejecting a paid format twice leaves spend intact and releases one hold", async (t) => {
      const { state, owner, start, advance } = await fixture(t)
      state.historyMime = "video/webm"
      await start()
      advance(60)
      await Promise.all([reconcileDownloads(), reconcileDownloads()])
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      const [budget] = await getDb().select().from(budgets)
      assert.equal(budget.spent, 1)
      assert.equal(budget.reserved, 0)
      assert.equal(state.posts, 1)
      assert.equal((await getDb().select().from(adjustments)).length, 0)
    })

    for (const [testId, faults, fee] of [
      ["R46", 1, 0],
      ["R47", 3, 2],
      ["R47", 4, 2],
    ] as const) {
      test(
        testId + ": persist a failed file's disputed fee despite " + faults + " write faults",
        async (t) => {
          const { state, start, advance, check } = await fixture(t)
          state.ready = false
          state.historyStatus = 2
          state.historyFee = fee
          await start()
          state.historyFailures = faults
          advance(31)
          const result = await check()
          assert.equal(result.task.status, "failed")
          assert.equal(result.quota.remaining, 3)
          assert.equal(state.historyFailures, 0)
          const [row] = await getDb().select().from(operations)
          assert.equal(row.review, true)
          if (faults >= 3) {
            if (faults === 3) {
              assert.equal(row.historyCost, fee)
              state.historyFee = 1
            }
            assert.ok(row.nextCheck !== null)
            advance(1300)
            await cleanExpiredMedia()
            await reconcileDownloads()
            assert.equal(state.history, 2)
          }
          const { rows } = await listCostReviews()
          assert.equal(rows[0].history, fee)
          assert.equal(rows[0].net, 1)
          assert.equal(await charges(), 1)
          assert.equal(state.posts, 1)
        }
      )
    }

    test("R48: a return to the verified price cannot erase an open conflict", async (t) => {
      const { owner, input, state, start, advance, check } = await fixture(t)
      state.header = ""
      state.body = -1
      state.ready = false
      await start()
      await resolveUnsettled(proof(owner, input.requestId))
      state.historyFee = 2
      advance(6)
      await check()
      state.historyFee = 1
      advance(31)
      await check()
      const { rows } = await listCostReviews()
      assert.equal(state.history, 2)
      assert.equal(rows[0].history, 2)
      assert.equal(rows[0].net, 1)
      assert.equal(state.posts, 1)
    })

    test("R49: cron checks delivery after settlement with the browser closed", async (t) => {
      const { owner, state, start, advance } = await fixture(t)
      await start()
      state.historyStatus = 2
      advance(60)
      await reconcileDownloads()
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal(state.history, 1)
      assert.equal(await charges(), 1)
      assert.equal(state.posts, 1)
      assert.equal((await reconcileDownloads()).scanned, 0)
    })

    for (const rounds of [1, 2]) {
      test(
        (rounds === 1 ? "R50" : "R51") + ": preserve completed pages across throttled probes",
        async (t) => {
          const { state, start, advance, check } = await fixture(t)
          state.header = ""
          state.body = -1
          state.historyStatus = 2
          state.historyFee = 1
          state.historyPage = rounds * 3 + 1
          state.throttled = true
          await start()
          for (let i = 0; i < rounds; i++) {
            advance(31)
            assert.equal((await check()).task.error, "busy")
          }
          state.throttled = false
          advance(31)
          const result = await check()
          assert.deepEqual(
            state.pages,
            Array.from({ length: state.historyPage }, (_, i) => i + 1)
          )
          assert.equal(result.task.status, "failed")
          assert.equal(result.quota.remaining, 3)
          assert.equal(state.posts, 1)
          assert.equal(await charges(), 1)
        }
      )
    }

    for (const cron of [true, false]) {
      test(
        (cron ? "R55" : "R56") +
          ": rejection survives a failed delivery write and a later positive probe",
        async (t) => {
          const { state, start, advance, check, file, owner } = await fixture(t)
          await start()
          advance(31)
          state.historyMime = "audio/mp4"
          if (cron) {
            state.writeFailures = 1
            await reconcileDownloads()
          } else {
            state.ready = false
            state.beforeProbe = async () => {
              state.writeFailures = 3
            }
            await check()
            state.beforeProbe = undefined
          }
          assert.equal(state.writeFailures, 0)
          state.ready = true
          advance(33)
          const result = await check()
          assert.equal(result.task.error, "invalid_format")
          assert.equal(result.task.status, "failed")
          assert.equal(result.quota.used, 0)
          assert.equal((await readQuota(owner)).quota.remaining, 3)
          await assert.rejects(file(), /expired/)
          assert.equal(await charges(), 1)
          assert.equal(state.posts, 1)
        }
      )
    }

    for (const changed of [false, true]) {
      test(
        (changed ? "R58" : "R57") + ": a failed task write cannot lose the first history fee",
        async (t) => {
          const { state, start, owner, advance } = await fixture(t)
          state.header = ""
          state.body = -1
          state.historyFee = 1
          state.historyMime = "audio/mp4"
          await start()
          state.writeFailures = 1
          if (changed) state.historyFailures = 4
          await reconcileDownloads()
          if (changed) {
            // The first fee only reached the recovery queue. The next exact
            // lookup reports zero, which cannot authorize an automatic refund.
            const [queued] = await getDb().select().from(operations)
            assert.equal(queued.deferredFee, 1)
            state.historyFee = 0
            advance(301)
            await reconcileDownloads()
            assert.equal(state.history, 2)
          }
          const [row] = await getDb().select().from(operations)
          assert.equal(row.netCost, 1)
          assert.equal(row.historyCost, changed ? 0 : 1)
          if (changed) assert.equal(row.review, true)
          assert.equal(await charges(), 1)
          assert.equal((await readQuota(owner)).quota.remaining, 3)
          assert.equal(state.posts, 1)
        }
      )
    }
    for (const purge of [false, true]) {
      test(
        (purge ? "R60" : "R59") +
          ": history recovery survives first settlement" +
          (purge ? " and cleanup" : ""),
        async (t) => {
          const { state, start, owner, input, advance, check } = await fixture(t)
          state.settlementFailures = 3
          await start()
          state.historyFailures = 4
          state.historyFee = 2
          state.historyStatus = 2
          state.ready = false
          advance(31)
          assert.equal((await check()).quota.remaining, 3)
          const [before] = await getDb().select().from(operations)
          assert.equal(before.status, "settlement_pending")
          assert.ok(before.review && before.nextCheck !== null)
          await settlePending(owner, input.requestId)
          if (purge) {
            advance(1300)
            await cleanExpiredMedia()
            assert.equal((await getDb().select().from(tasks)).length, 0)
            await reconcileDownloads()
            assert.equal(state.history, 2)
            const { rows } = await listCostReviews()
            assert.equal(rows[0].history, 2)
            assert.equal(rows[0].net, 1)
          } else {
            const [after] = await getDb().select().from(operations)
            assert.equal(after.status, "settled")
            assert.ok(after.nextCheck !== null)
          }
          assert.equal(await charges(), 1)
          assert.equal(state.posts, 1)
        }
      )
    }
    for (const count of [50, 100]) {
      test(
        (count === 50 ? "R61" : "R62") +
          ": live delivery gets time despite " +
          count +
          " overdue costs",
        async (t) => {
          const { state, start, owner, advance } = await fixture(t)
          await start()
          const [paid] = await getDb().select().from(operations)
          const rows = Array.from({ length: count }, (_, i) => ({
            ...paid,
            owner: randomUUID(),
            taskId: randomUUID(),
            recordId: String(i + 100),
            headerCost: null,
            bodyCost: null,
            cost: null,
            netCost: null,
            review: true,
            status: "reconciliation_required" as const,
            nextCheck: Date.now() - 1000,
          }))
          await getDb().insert(operations).values(rows)
          await getDb()
            .update(budgets)
            .set({ reserved: count * 10 })
          state.historyStatus = 2
          advance(count === 50 ? 540 : 60)
          for (let i = 0; i < count / 50; i++) {
            if (i) advance(300)
            const scan = await reconcileDownloads()
            assert.ok(scan.scanned <= 50 && scan.scanned > 1)
          }
          assert.equal((await readQuota(owner)).quota.remaining, 3)
          assert.equal((await getDb().select().from(tasks))[0].data.status, "failed")
          assert.equal(await charges(), 1 + count * 10)
          assert.equal(state.posts, 1)
        }
      )
    }

    for (const invalid of [false, true]) {
      test(
        (invalid ? "R64" : "R63") + ": resume page four at Retry-After before authorizing delivery",
        async (t) => {
          const { state, start, advance, check, file } = await fixture(t)
          state.header = ""
          state.body = -1
          state.historyFee = 1
          state.historyPage = 4
          state.historyMime = invalid ? "audio/mp4" : "video/mp4"
          state.throttled = true
          await start()
          advance(6)
          const first = await check()
          assert.equal(first.task.retryAfterMs, 5000)
          assert.equal(first.quota.used, 0)
          state.throttled = false
          advance(5)
          const second = await check()
          assert.deepEqual(state.pages, [1, 2, 3, 4])
          assert.equal(second.task.status, invalid ? "failed" : "ready")
          assert.equal(second.quota.used, invalid ? 0 : 1)
          if (invalid) await assert.rejects(file(), /expired/)
          assert.equal(await charges(), 1)
          assert.equal(state.posts, 1)
        }
      )
    }

    test("R72: unknown video or audio sizes go straight to Lumox, known oversize never posts", async (t) => {
      const { owner, state, input } = await fixture(t)
      const sample = {
        ...media,
        parseId: randomUUID(),
        videos: [
          { ...media.videos[0], size: null },
          { ...media.videos[1], size: 500 * 1024 * 1024 + 1 },
        ],
      }
      await saveParse(owner, { media: sample, url: "https://www.youtube.com/watch?v=" + videoId })
      const create = (formatId: string, type: "audio" | "video") =>
        startDownload(owner, {
          ...input,
          requestId: randomUUID(),
          parseId: sample.parseId,
          formatId,
          type,
        })
      await assert.rejects(create("19", "video"), /invalid_format/)
      assert.equal(state.posts, 0)
      assert.equal((await create("18", "video")).task.status, "preparing")
      assert.equal((await create("0", "audio")).task.status, "preparing")
      assert.equal(state.posts, 2)
      assert.equal(state.probes + state.history, 0)
      assert.equal(await charges(), 2)
    })

    for (const reason of [40020, 40070, 40071, 40110, 50004]) {
      test("R73: shared pause " + reason + " blocks new work only, then expires", async (t) => {
        const { owner, state, input, start, check, file, advance } = await fixture(t)
        await start()
        state.noReceipt = true
        state.errorCode = reason
        state.header = "0"
        state.body = 0
        const another = () =>
          startDownload(owner, { ...input, formatId: "19", requestId: randomUUID() })
        await assert.rejects(another(), /paused/)
        assert.equal(await charges(), 1)
        assert.equal((await start(randomUUID())).reused, true)
        assert.equal((await check()).quota.used, 1)
        assert.equal((await file()).url, "https://example.invalid/asset")
        advance(299)
        await assert.rejects(another(), /paused/)
        assert.equal(state.posts, 2)
        assert.equal((await readQuota(owner)).quota.remaining, 2)
        advance(1)
        state.errorCode = 0
        state.header = "1"
        state.body = 1
        state.noReceipt = false
        assert.equal((await another()).task.status, "preparing")
        assert.equal(state.posts, 3)
      })
    }

    test("R74: zero balance on a paid success survives a failed notification and suspends other owners", async (t) => {
      const { state, start, check } = await fixture(t)
      process.env.MEDIA_ALERT_WEBHOOK_URL = "https://example.invalid/alerts"
      state.alertFailure = true
      state.balance = "0"
      await start()
      assert.equal((await check()).quota.used, 1)
      const other = randomUUID()
      const parsed = { ...media, parseId: randomUUID() }
      await saveParse(other, { media: parsed, url: "https://www.youtube.com/watch?v=" + videoId })
      await assert.rejects(
        startDownload(other, {
          requestId: randomUUID(),
          parseId: parsed.parseId,
          type: "video",
          formatId: "18",
        }),
        /paused/
      )
      assert.equal((await readQuota(other)).quota.remaining, 3)
      assert.equal(await charges(), 1)
      assert.equal(state.posts, 1)
      assert.equal(state.alerts.length, 1)
      assert.deepEqual(JSON.parse(state.alerts[0]), {
        event: "creation_paused",
        reason: 40020,
        delay: 300000,
      })
    })

    test("R75: concurrent account errors coalesce, respect longer Retry-After and ignore file errors", async (t) => {
      const { state, start, advance } = await fixture(t)
      process.env.MEDIA_ALERT_WEBHOOK_URL = "https://example.invalid/alerts"
      await observeProvider(40401, null, 0)
      await observeProvider(42900, null, 10000)
      assert.equal(state.alerts.length, 0)
      await Promise.all([observeProvider(40070, null, 600000), observeProvider(40070, null, 0)])
      advance(301)
      await assert.rejects(start(), /paused/)
      assert.equal(state.alerts.length, 1)
      assert.equal(state.posts, 0)
      assert.equal(await charges(), 0)
      advance(300)
      await start()
      assert.equal(state.posts, 1)
    })

    test("R76: an ambiguous maintenance response preserves the cost hold and never replays", async (t) => {
      const { state, start, owner } = await fixture(t)
      state.errorCode = 40070
      state.noReceipt = true
      const result = await start()
      assert.equal(result.task.status, "reconciling")
      assert.equal((await start(randomUUID())).reused, true)
      assert.equal((await readQuota(owner)).quota.pending, 1)
      assert.equal(await charges(), 10)
      assert.equal(state.posts, 1)
    })

    test("R77: UTC summary keeps time and spend after cleanup without counting retries or empty days", async (t) => {
      const { state, start, check, advance } = await fixture(t)
      await parseMedia(videoId)
      state.errorCode = 40401
      await assert.rejects(parseMedia(videoId), /unavailable/)
      state.errorCode = 0
      await start()
      advance(5)
      await check()
      await check()
      await start(randomUUID())
      advance(43201)
      await cleanExpiredMedia()
      const row = await dailySummary()
      assert.deepEqual(row, {
        day: "2026-12-15",
        parses: 2,
        parsed: 1,
        intents: 1,
        accepted: 1,
        ready: 1,
        audio: 0,
        hd: 0,
        p50_ms: 5000,
        p90_ms: 5000,
        parse_rate: 0.5,
        ready_rate: 1,
        suspected_repeats: 0,
        repeat_rate: 0,
        quota_anomalies: 0,
        quota_anomaly_rate: 0,
        review: 0,
        overdue: 0,
        over_hold: 0,
        spent: "1",
        held: "0",
        mismatch: false,
      })
      assert.deepEqual(await dailySummary("2026-12-15"), row)
      assert.equal((await dailySummary("2026-12-14")).p50_ms, null)
      assert.equal(state.posts, 1)
    })

    test("R81: flag short-interval charges across midnight and quota drift only while usage exists", async (t) => {
      const { start, check, advance, owner, state } = await fixture(t)
      process.env.MEDIA_ALERT_WEBHOOK_URL = "https://example.invalid/alerts"
      await start()
      advance(5)
      await check()
      // Inject a second receipt for the same selection and corrupt the quota
      // snapshot. No extra POST is needed to verify the report or its alert.
      await getDb()
        .update(operations)
        .set({ requestedAt: Date.parse("2026-12-15T00:00:02Z") })
      await getDb().insert(budgets).values({ day: "2026-12-14", spent: 1 })
      const [row] = await getDb().select().from(operations)
      await getDb()
        .insert(operations)
        .values({
          ...row,
          owner,
          taskId: randomUUID(),
          recordId: "900",
          day: "2026-12-14",
          requestedAt: Date.parse("2026-12-14T23:59:58Z"),
        })
      await getDb().update(usage).set({ used: 2 })
      advance(43200)
      const stats = await dailySummary()
      assert.equal(stats.suspected_repeats, 1)
      assert.equal(stats.repeat_rate, 1)
      assert.equal(stats.quota_anomalies, 1)
      assert.equal(stats.quota_anomaly_rate, 1)
      assert.equal(stats.parse_rate, null)
      await reportPreviousDay()
      assert.equal(JSON.parse(state.alerts[0]).quotaAnomalies, 1)
      advance(86400)
      await cleanExpiredMedia()
      assert.equal((await dailySummary("2026-12-15")).quota_anomalies, null)
      assert.equal(state.posts, 1)
    })

    test("R78: alert on overdue holds and ledger mismatches without leaking a media identifier", async (t) => {
      const { state, start, advance } = await fixture(t)
      process.env.MEDIA_ALERT_WEBHOOK_URL = "https://example.invalid/alerts"
      state.lostPost = true
      await start()
      advance(43201)
      await getDb().update(budgets).set({ spent: 2 })
      const stats = await dailySummary()
      assert.equal(stats.overdue, 1)
      assert.equal(stats.mismatch, true)
      assert.equal(state.alerts.length, 0)
      await reportPreviousDay()
      assert.equal(state.alerts.length, 1)
      assert.equal(JSON.parse(state.alerts[0]).event, "daily_review")
      assert.equal(state.alerts[0].includes(videoId), false)
      assert.equal(state.posts, 1)
      assert.equal(await charges(), 12)
    })

    for (const code of [40072, 50001, 50002, 50003]) {
      test(
        "R15: paid error " + code + " preserves the owned receipt and prevents another POST",
        async (t) => {
          const { start, state } = await fixture(t)
          state.errorCode = code
          assert.equal((await start()).task.status, "reconciling")
          assert.equal((await start(randomUUID())).reused, true)
          assert.equal(state.posts, 1)
          const [row] = await getDb().select().from(operations)
          assert.equal(row.recordId, "42")
          assert.equal(row.headerCost, 1)
          assert.equal(row.review, true)
          assert.equal(await charges(), 1)
        }
      )
    }

    test("R15: conflicting zero fee on an error cannot release the hold", async (t) => {
      const { state, start } = await fixture(t)
      state.errorCode = 50001
      state.header = "0"
      await start()
      const [row] = await getDb().select().from(operations)
      assert.equal(row.headerCost, 0)
      assert.equal(row.bodyCost, 1)
      assert.equal(row.recordId, "42")
      assert.equal(row.status, "reconciliation_required")
      assert.equal(await charges(), 10)
      assert.equal((await start(randomUUID())).reused, true)
      assert.equal(state.posts, 1)
      await reconcileDownloads()
      assert.equal(await charges(), 1)
    })

    test("R16: unowned charge and ambiguous rejection stay held, explicit zero rejection releases", async (t) => {
      const { owner, input, start, state } = await fixture(t)
      state.noReceipt = true
      state.errorCode = 50002
      await start()
      const [row] = await getDb().select().from(operations)
      assert.equal(row.headerCost, 1)
      assert.equal(row.recordId, null)
      assert.equal(row.status, "reconciliation_required")
      assert.equal((await start(randomUUID())).reused, true)
      state.header = ""
      state.body = -1
      const attempt = (formatId: string) =>
        startDownload(owner, { ...input, formatId, requestId: randomUUID() })
      assert.equal((await attempt("19")).task.status, "reconciling")
      state.decline = true
      await assert.rejects(attempt("20"), /invalid_format/)
      assert.equal(await charges(), 20)
      assert.equal((await readQuota(owner)).quota.pending, 2)
      assert.equal(state.posts, 3)
    })

    test("R17: expiry survives a clock reversal after a replacement takes the last slot", async (t) => {
      const { owner, input, start, check, state, advance } = await fixture(t)
      await start()
      advance(1)
      for (const formatId of ["19", "20"]) {
        const requestId = randomUUID()
        await startDownload(owner, { ...input, formatId, requestId })
        await checkTask(owner, requestId)
      }
      advance(599.001)
      const replacement = await start(randomUUID())
      assert.equal(replacement.reused, false)
      advance(-0.002)
      const old = await check()
      assert.equal(old.task.status, "expired")
      assert.equal(old.quota.pending, 1)
      assert.equal((await checkTask(owner, replacement.task.downloadId)).quota.used, 3)
      assert.equal((await readQuota(owner)).quota.used, 3)
      assert.equal(state.probes, 3)
    })

    test("R18: database time wins over a slow worker at the expiry boundary", async (t) => {
      const { owner, state, start, check, file } = await fixture(t)
      await start()
      state.dbSkew = 600001
      assert.equal((await check()).task.status, "expired")
      state.dbSkew = 599999
      await assert.rejects(file(), /expired/)
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal(state.probes, 0)
      assert.equal((await getDb().select().from(usage)).length, 0)
    })

    function proof(owner: string, taskId: string) {
      return {
        owner,
        taskId,
        recordId: "42",
        videoId,
        resourceType: "video",
        formatId: "18",
        finalCost: 1,
        revision: 1,
        evidenceId: "operator-1",
        reason: "independently verified receipt",
      }
    }

    test("R19: first evidence settles a lost receipt once after cleanup, even on concurrent replay", async (t) => {
      const { start, owner, input, state, advance } = await fixture(t)
      state.receiptFailures = 3
      await assert.rejects(start(), /unknown/)
      advance(1300)
      await reconcileDownloads()
      await cleanup(
        new Request("https://example.invalid/api/cron/cleanup", {
          headers: { authorization: "Bearer test-only" },
        })
      )
      assert.equal((await getDb().select().from(tasks)).length, 0)
      const data = proof(owner, input.requestId)
      await assert.rejects(resolveUnsettled({ ...data, formatId: "21" }), /conflict/)
      await assert.rejects(resolveUnsettled({ ...data, recordId: null }))
      assert.equal(await charges(), 10)
      const result = await Promise.all([resolveUnsettled(data), resolveUnsettled(data)])
      assert.deepEqual(result.sort(), ["duplicate", "settled"])
      assert.equal(await charges(), 1)
      assert.equal((await getDb().select().from(adjustments)).length, 1)
      assert.equal((await readQuota(owner)).quota.used, 0)
      assert.equal((await listCostReviews()).rows.length, 0)
      assert.equal(state.posts, 1)
    })

    test("R20: verified no charge releases both holds exactly once", async (t) => {
      const { start, owner, input, state, advance } = await fixture(t)
      state.lostPost = true
      await start()
      advance(36)
      await reconcileDownloads()
      const data = {
        ...proof(owner, input.requestId),
        recordId: null,
        finalCost: 0,
        reason: "verified no dispatch charge",
      }
      assert.equal(await resolveUnsettled(data), "released")
      assert.equal(await resolveUnsettled(data), "duplicate")
      await assert.rejects(resolveUnsettled({ ...data, recordId: "42", finalCost: 1 }), /conflict/)
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal(await charges(), 0)
      assert.equal(state.posts, 1)
    })

    test("R21: review cursor and task lookup retain unresolved operations across scans", async (t) => {
      const { start, owner, input, state, advance } = await fixture(t)
      state.lostPost = true
      await start()
      await startDownload(owner, { ...input, formatId: "19", requestId: randomUUID() })
      advance(36)
      await reconcileDownloads()
      await reconcileDownloads()
      const first = await listCostReviews({ limit: 1 })
      assert.ok(first.next)
      const last = await listCostReviews({ limit: 1, after: first.next })
      assert.equal(last.next, undefined)
      assert.notEqual(first.rows[0].taskId, last.rows[0].taskId)
      const target = await listCostReviews({ taskId: input.requestId })
      assert.deepEqual(
        target.rows.map((row) => row.taskId),
        [input.requestId]
      )
      assert.equal(state.history, 0)
      assert.equal(state.posts, 2)
    })

    test("R23: slow probes check owned history at a bounded cadence and retain actual cost", async (t) => {
      const { state, start, check, advance } = await fixture(t)
      state.ready = false
      state.historyStatus = 2
      state.historyId = 43
      await start()
      for (let i = 0; i < 5; i++) {
        advance(5)
        assert.equal((await check()).task.status, "preparing")
      }
      assert.equal(state.history, 0)
      advance(5)
      assert.equal((await check()).task.status, "preparing")
      state.historyId = 42
      for (let i = 0; i < 5; i++) {
        advance(5)
        await check()
      }
      assert.equal(state.history, 1)
      advance(5)
      const result = await check()
      assert.equal(result.task.status, "failed")
      assert.equal(result.quota.remaining, 3)
      assert.equal(state.history, 2)
      assert.equal(state.posts, 1)
      assert.equal(await charges(), 1)
    })

    test("R24: exact record on page two survives malformed unrelated rows", async (t) => {
      const { state, start, check, advance } = await fixture(t)
      state.mime = "audio/mp4"
      state.badRow = true
      state.historyPage = 2
      await start()
      advance(6)
      assert.equal((await check()).task.status, "preparing")
      assert.equal(state.history, 2)
      assert.equal(state.posts, 1)
    })

    test("R25: bounded history scans defer missing evidence without blocking other settlements", async (t) => {
      const { owner, input, state, start } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyPage = 99
      await start()
      state.header = "1"
      state.body = 1
      state.settlementFailures = 3
      await startDownload(owner, { ...input, formatId: "19", requestId: randomUUID() })
      assert.equal((await reconcileDownloads()).completed, 1)
      assert.equal(state.history, 3)
      assert.equal((await reconcileDownloads()).scanned, 0)
      assert.equal(await charges(), 11)
      assert.equal(state.posts, 2)
    })

    test("R25: one broken settlement cannot monopolize the next scan", async (t) => {
      const { state, start, advance } = await fixture(t)
      state.settlementFailures = 4
      await start()
      assert.deepEqual(await reconcileDownloads(), { scanned: 1, completed: 0, failed: 1 })
      assert.equal((await reconcileDownloads()).scanned, 0)
      advance(901)
      assert.equal((await reconcileDownloads()).completed, 1)
      assert.equal(await charges(), 1)
      assert.equal(state.posts, 1)
    })

    test("different visitors race for the last provider slot, loser keeps their free quota", async (t) => {
      const { owner, input, start, state } = await fixture(t)
      process.env.LUMOX_DAILY_CREDITS = "10"
      const other = randomUUID()
      const secondParse = { ...media, parseId: randomUUID() }
      await saveParse(other, {
        media: secondParse,
        url: "https://www.youtube.com/watch?v=" + videoId,
      })
      const attempts = await Promise.allSettled([
        start(),
        startDownload(other, { ...input, parseId: secondParse.parseId }),
      ])
      assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1)
      assert.equal(state.posts, 1)
      const left = await Promise.all(
        [owner, other].map(async (id) => (await readQuota(id)).quota.remaining)
      )
      assert.deepEqual(left.sort(), [2, 3])
      assert.equal((await getDb().select().from(operations)).length, 1)
      assert.equal(await charges(), 1)
    })

    test("missing creation costs are resolved only from the exact provider history record", async (t) => {
      const { state, start, advance } = await fixture(t)
      state.header = ""
      state.body = -1
      state.historyId = 43
      assert.equal((await start()).task.status, "preparing")
      assert.equal(await charges(), 10)
      state.body = 2
      await reconcileDownloads()
      assert.equal(await charges(), 10)
      state.historyId = 42
      advance(901)
      await Promise.all([reconcileDownloads(), reconcileDownloads()])
      assert.equal(await charges(), 2)
      const [op] = await getDb().select().from(operations)
      assert.equal(op.bodyCost, null)
      assert.equal(op.headerCost, null)
      assert.equal(op.cost, 2)
      assert.equal(state.history, 2)
      assert.equal(state.posts, 1)
    })

    test("R08/R09 an alias restores the same owner and a charged creating task survives 75s", async (t) => {
      const { owner, input, state, start, advance } = await fixture(t)
      state.writeFailures = 3
      await assert.rejects(start(), /unknown/)
      const alias = randomUUID()
      assert.equal((await start(alias)).reused, true)
      advance(75)
      const recovered = await restore(owner, alias)
      assert.equal(recovered.task.downloadId, input.requestId)
      assert.equal(recovered.task.status, "creating")
      assert.equal(recovered.quota.pending, 1)
      await assert.rejects(restore(randomUUID(), alias), /expired/)
      assert.equal((await checkTask(owner, alias)).task.status, "preparing")
      assert.equal(state.history, 1)
      assert.equal(state.posts, 1)
    })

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
      assert.equal(await charges(), 1)
      assert.equal((await readQuota(owner)).quota.used, 1)
      assert.equal((await start(randomUUID())).reused, false)
      assert.equal(state.posts, 2)
    })

    test("a MIME mismatch retains the charge and recovers only the owned record", async (t) => {
      const { state, start, advance, check, file } = await fixture(t)
      state.mime = "audio/mp4"
      state.historyId = 43
      assert.equal((await start()).task.status, "reconciling")
      assert.equal(await charges(), 1)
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
      assert.equal(await charges(), 1)
    })

    test("R07 confirmed wrong file releases the user slot but retains actual spend", async (t) => {
      const { state, start, advance, check, file } = await fixture(t)
      state.mime = state.historyMime = "audio/mp4"
      await start()
      advance(6)
      const result = await check()
      assert.equal(result.task.status, "failed")
      assert.equal(result.quota.remaining, 3)
      assert.equal((await check()).quota.used, 0)
      assert.equal((await getDb().select().from(adjustments)).length, 0)
      await assert.rejects(file())
      assert.equal(await charges(), 1)
    })

    test("transient storage faults and lost replies retry writes only", async (t) => {
      const { state, start, check } = await fixture(t)
      state.writeFailures = 1
      state.lostReply = true
      state.settlementTimeout = true
      assert.equal((await start()).task.status, "preparing")
      assert.equal(state.writeFailures, 0)
      assert.equal(state.lostReply, false)
      assert.equal(state.settlementTimeout, false)
      assert.equal((await check()).quota.used, 1)
      assert.equal(state.posts, 1)
      assert.equal(await charges(), 1)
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
      assert.equal(await charges(), 1)
    })

    test("discounted gateway charge wins and a conflict remains auditable", async (t) => {
      const { state, owner, start } = await fixture(t)
      state.body = 10
      const warnings = t.mock.method(console, "warn", () => {})
      await start()
      const [task] = (await readAccount(owner)).tasks
      assert.equal(await charges(), 1)
      assert.equal(task.cost, 1)
      assert.equal(task.reported, 10)
      const [row] = await getDb().select().from(operations)
      assert.equal(row.headerCost, 1)
      assert.equal(row.bodyCost, 10)
      assert.equal(row.review, true)
      assert.ok(
        warnings.mock.calls.some((c) => String(c.arguments[0]).includes("billing mismatch"))
      )
    })

    test("malformed fee header uses validated body, never a zero from coercion", async (t) => {
      const { state, start } = await fixture(t)
      state.header = ""
      state.body = 3
      await start()
      assert.equal(await charges(), 3)
    })

    test("VIP settlement is idempotent and reserves the full maximum at the boundary", async (t) => {
      const { owner, state, input } = await fixture(t)
      process.env.LUMOX_DAILY_CREDITS = "10"
      await startDownload(owner, input)
      await Promise.all(
        [1, 1, 1].map((cost) => recordOutcome(owner, input.requestId, { recordId: "42", cost }))
      )
      assert.equal(await charges(), 1)
      const next = (formatId: string) =>
        startDownload(owner, { ...input, requestId: randomUUID(), formatId })
      await assert.rejects(next("19"), /service/)
      assert.equal((await readQuota(owner)).quota.pending, 1)
      process.env.LUMOX_DAILY_CREDITS = "11"
      state.lostPost = true
      const attempts = await Promise.allSettled([next("19"), next("20")])
      assert.equal(attempts.filter((r) => r.status === "fulfilled").length, 1)
      assert.equal(await charges(), 11)
      assert.equal(state.posts, 2)
    })

    test("20 concurrent submissions and probes share one charge, including request aliases", async (t) => {
      const { owner, input, start, check, state, file } = await fixture(t)
      const ids = Array.from({ length: 20 }, (_, n) => (n % 2 ? randomUUID() : input.requestId))
      const results = await Promise.all(ids.map((id) => start(id)))
      assert.equal(new Set(results.map((r) => r.task.downloadId)).size, 1)
      assert.equal(results.filter((r) => !r.reused).length, 1)
      assert.equal(state.posts, 1)
      await Promise.all(Array.from({ length: 20 }, () => check()))
      assert.equal(state.probes, 1)
      assert.equal((await check()).quota.used, 1)
      assert.deepEqual(await file(), await getFile(owner, ids[1]))
      assert.equal(await charges(), 1)
      await assert.rejects(getFile(randomUUID(), ids[1]), /expired/)
      await assert.rejects(startDownload(owner, { ...input, formatId: "19" }), /conflict/)
      assert.equal(state.posts, 1)
    })

    test("ten distinct concurrent files including audio share three slots, without affecting another visitor", async (t) => {
      const { owner, input, state } = await fixture(t)
      const first = await startDownload(owner, { ...input, type: "audio", formatId: "0" })
      const results = await Promise.allSettled(
        Array.from({ length: 9 }, (_, n) =>
          startDownload(owner, { ...input, requestId: randomUUID(), formatId: String(18 + n) })
        )
      )
      const accepted = [first]
      for (const result of results) {
        if (result.status === "fulfilled") accepted.push(result.value)
        else assert.equal(result.reason.code, "limit")
      }
      assert.equal(accepted.length, 3)
      assert.equal(state.posts, 3)
      assert.equal((await readQuota(owner)).quota.pending, 3)
      await Promise.all(accepted.map((r) => checkTask(owner, r.task.downloadId)))
      const { quota } = await readQuota(owner)
      assert.equal(quota.used, 3)
      assert.equal(quota.pending, 0)
      assert.equal(quota.remaining, 0)
      assert.equal((await readQuota(randomUUID())).quota.remaining, 3)
      assert.equal(await charges(), 3)
    })

    test("a cross-midnight probe settles the original UTC day exactly once", async (t) => {
      const { owner, input, check, advance } = await fixture(t)
      advance(43197)
      const parseId = randomUUID()
      await saveParse(owner, {
        media: { ...media, parseId },
        url: "https://www.youtube.com/watch?v=" + videoId,
      })
      await startDownload(owner, { ...input, parseId })
      advance(5)
      await Promise.all([check(), check()])
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.deepEqual(await getDb().select().from(usage), [{ owner, day: "2026-12-15", used: 1 }])
      assert.equal((await getDb().select().from(budgets))[0].day, "2026-12-15")
    })

    test("R01 a missing database and a rollback after reservation both block dispatch", async (t) => {
      const { owner, start, state } = await fixture(t)
      const url = process.env.DATABASE_URL
      delete process.env.DATABASE_URL
      try {
        await assert.rejects(start(), /service/)
      } finally {
        process.env.DATABASE_URL = url
      }
      state.rollbackDispatch = true
      await assert.rejects(start(), /service/)
      assert.equal(state.posts, 0)
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal((await getDb().select().from(requests)).length, 0)
      assert.equal((await getDb().select().from(operations)).length, 0)
      assert.equal(await charges(), 0)
    })

    test("R02 an independent session finds a lost commit; only an unsent intent can be cancelled", async (t) => {
      const { owner, input, state, start, advance, check } = await fixture(t)
      state.loseDispatch = true
      const restored = await start()
      assert.equal(restored.task.downloadId, input.requestId)
      assert.equal(restored.reused, true)
      assert.equal((await start()).quota.pending, 1)
      assert.equal(await charges(), 10)
      advance(36)
      assert.equal((await reconcileDownloads()).completed, 1)
      assert.equal((await check()).task.status, "failed")
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal(await claimDispatch(owner, input.requestId), false)
      assert.equal((await start()).reused, true)
      assert.equal(state.posts, 0)
      assert.equal(await charges(), 0)
    })

    test("R02 an ambiguous POST is never resent or treated as unpaid by a scan", async (t) => {
      const { owner, input, state, start, advance } = await fixture(t)
      state.lostPost = true
      await start()
      advance(36)
      await reconcileDownloads()
      await reconcileDownloads()
      await start()
      assert.equal(await claimDispatch(owner, input.requestId), false)
      assert.equal((await readQuota(owner)).quota.pending, 1)
      assert.equal(await charges(), 10)
      assert.equal(state.posts, 1)
      const [operation] = await getDb().select().from(operations)
      assert.equal(operation.status, "reconciliation_required")
      assert.equal(operation.review, true)
    })

    async function budget() {
      const [row] = await getDb().select().from(budgets)
      return { day: row.day, reserved: row.reserved, spent: row.spent }
    }

    test("R03 a ready file repairs a failed settlement without charging the user twice", async (t) => {
      const { state, start, check } = await fixture(t)
      state.settlementFailures = 3
      await start()
      assert.equal((await check()).task.status, "ready")
      assert.deepEqual(await budget(), { day: "2026-12-15", reserved: 10, spent: 0 })
      const [pending] = await getDb().select().from(operations)
      assert.equal(pending.cost, 1)
      assert.equal(pending.status, "settlement_pending")
      const responses = await Promise.all([check(), check()])
      assert.ok(responses.every((r) => r.quota.used === 1 && r.quota.pending === 0))
      assert.deepEqual(await budget(), { day: "2026-12-15", reserved: 0, spent: 1 })
      assert.equal(state.posts, 1)
    })

    test("R04 authenticated cron settles after tab close and expiry even with creation disabled", async (t) => {
      const { owner, state, start, advance } = await fixture(t)
      state.settlementFailures = 3
      await start()
      advance(1500)
      process.env.DOWNLOAD_CREATION_ENABLED = "false"
      const url = "https://example.invalid/api/cron/download-reconcile"
      assert.equal((await scan(new Request(url))).status, 401)
      assert.equal(await charges(), 10)
      for (const expected of [1, 0]) {
        const response = await scan(
          new Request(url, { headers: { authorization: "Bearer test-only" } })
        )
        assert.equal(response.status, 200)
        assert.equal((await response.json()).completed, expected)
        assert.equal(await charges(), 1)
      }
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      await assert.rejects(start(randomUUID()), /service/)
      assert.equal(state.posts, 1)
    })

    for (const concurrency of [1, 2]) {
      test(
        concurrency === 1
          ? "R05 a verified refund adjusts the original UTC budget only"
          : "R06 concurrent adjustment and replay apply a single delta",
        async (t) => {
          const { owner, input, state, start, check, advance } = await fixture(t)
          await start()
          await check()
          advance(86400)
          const evidence = {
            owner,
            taskId: input.requestId,
            recordId: "42",
            evidenceId: "review-order-1",
            revision: 1,
            finalCost: 0,
            reason: "confirmed refund",
          }
          const outcomes = await Promise.all(
            Array.from({ length: concurrency }, () => applyConfirmedCost(evidence))
          )
          assert.equal(outcomes.filter((o) => o === "adjusted").length, 1)
          assert.equal(await applyConfirmedCost(evidence), "duplicate")
          assert.equal(await applyConfirmedCost({ ...evidence, finalCost: 10 }), "review")
          await assert.rejects(applyConfirmedCost({ ...evidence, recordId: "43" }), /conflict/)
          assert.deepEqual(await budget(), { day: "2026-12-15", reserved: 0, spent: 0 })
          const ledger = await getDb().select().from(adjustments)
          assert.equal(ledger.length, 1)
          assert.equal(ledger[0].delta, -1)
          const [op] = await getDb().select().from(operations)
          assert.equal(op.cost, 1)
          assert.equal(op.netCost, 0)
          assert.equal(op.review, true)
          assert.equal((await getDb().select().from(usage))[0].used, 1)
          assert.equal(state.posts, 1)
        }
      )
    }

    test("a confirmed rejection releases both holds, a lost POST keeps the cost unresolved", async (t) => {
      const { state, owner, start, advance } = await fixture(t)
      state.decline = true
      await assert.rejects(start(), /invalid_format/)
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal(await charges(), 0)
      state.decline = false
      state.lostPost = true
      const pending = await start(randomUUID())
      assert.equal(pending.task.status, "reconciling")
      assert.equal(pending.quota.pending, 1)
      assert.equal((await start(randomUUID())).reused, true)
      advance(601)
      assert.equal((await readQuota(owner)).quota.remaining, 3)
      assert.equal(await charges(), 10)
      assert.equal(state.posts, 2)
    })

    test("receipt retries and ownership checks never hand another task a provider record", async (t) => {
      const { state, owner, input, start } = await fixture(t)
      state.receiptFailures = 2
      await start()
      assert.equal(state.receiptFailures, 0)
      assert.equal((await readReceipt(owner, input.requestId))?.cost, 1)
      assert.equal(await readReceipt(randomUUID(), input.requestId), null)
      state.lostPost = true
      const next = await startDownload(owner, { ...input, requestId: randomUUID(), formatId: "19" })
      await assert.rejects(
        recordOutcome(owner, next.task.downloadId, { recordId: "42", cost: 1 }),
        /service/
      )
      assert.equal(await readReceipt(owner, next.task.downloadId), null)
      assert.equal(await charges(), 11)
      assert.equal(state.posts, 2)
    })

    test("global rolling limit serializes contenders and opens at the oldest event's expiry", async (t) => {
      const { advance } = await fixture(t)
      await rateLimit("fixture", 2)
      advance(10)
      const attempts = await Promise.allSettled([rateLimit("fixture", 2), rateLimit("fixture", 2)])
      assert.equal(attempts.filter((a) => a.status === "fulfilled").length, 1)
      await assert.rejects(rateLimit("fixture", 2), { retryAfterMs: 50000 })
      advance(50)
      await rateLimit("fixture", 2)
      await rateLimit("other", 2)
    })

    test("cleanup enforces TTL without losing alias tombstones, usage or outstanding costs", async (t) => {
      const { owner, input, start, check, state, advance } = await fixture(t)
      const alias = randomUUID()
      await start()
      await start(alias)
      await check()
      state.lostPost = true
      await startDownload(owner, { ...input, requestId: randomUUID(), formatId: "19" })
      await assert.rejects(readParse(randomUUID(), input.parseId), /expired/)
      advance(1801)
      await assert.rejects(readParse(owner, input.parseId), /expired/)
      const secret = process.env.CRON_SECRET
      process.env.CRON_SECRET = "test-only"
      t.after(() => {
        if (secret === undefined) delete process.env.CRON_SECRET
        else process.env.CRON_SECRET = secret
      })
      const url = "https://example.invalid/api/cron/cleanup"
      assert.equal((await cleanup(new Request(url))).status, 401)
      for (let i = 0; i < 2; i++) {
        assert.equal(
          (await cleanup(new Request(url, { headers: { authorization: "Bearer test-only" } })))
            .status,
          204
        )
      }
      assert.equal((await getDb().select().from(parses)).length, 0)
      assert.equal((await getDb().select().from(tasks)).length, 0)
      assert.equal((await getDb().select().from(rateEvents)).length, 0)
      assert.equal((await readQuota(owner)).quota.used, 1)
      assert.equal(await charges(), 11)
      advance(48 * 3600)
      const fresh = { ...media, parseId: randomUUID() }
      await saveParse(owner, { media: fresh, url: "https://www.youtube.com/watch?v=" + videoId })
      for (const requestId of [alias, input.requestId]) {
        await assert.rejects(
          startDownload(owner, { ...input, requestId, parseId: fresh.parseId }),
          /expired/
        )
      }
      assert.equal(state.posts, 2)
    })
  }
)
