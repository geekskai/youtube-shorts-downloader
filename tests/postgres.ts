import { before, after, beforeEach } from "node:test"
import { randomUUID } from "node:crypto"
import { connect } from "node:net"
import { neonConfig, Client } from "@neondatabase/serverless"
import { migrate } from "drizzle-orm/neon-serverless/migrator"
import { sql } from "drizzle-orm"
import { getDb } from "../lib/db/client"

// Run the Neon wire driver against a private local Unix socket. The transport
// cannot reach Neon or an application database. No production URL is inherited.
export function localPostgres() {
  const path = process.env.MEDIA_TEST_PG_SOCKET
  if (!path?.startsWith("/"))
    throw new Error("Set MEDIA_TEST_PG_SOCKET to a local PostgreSQL socket")
  const socketPath = path
  class LocalSocket extends EventTarget {
    binaryType = "arraybuffer"
    readyState = 0
    socket = connect(socketPath)
    constructor() {
      super()
      this.socket.on("connect", () => {
        this.readyState = 1
        this.dispatchEvent(new Event("open"))
      })
      this.socket.on("data", (data) => this.dispatchEvent(new MessageEvent("message", { data })))
      this.socket.on("close", () => {
        this.readyState = 3
        this.dispatchEvent(new Event("close"))
      })
      this.socket.on("error", (error) => {
        console.error("test socket", error.message)
        this.dispatchEvent(new Event("error"))
      })
    }
    send(data: Uint8Array) {
      this.socket.write(data)
    }
    close() {
      this.socket.end()
    }
  }
  neonConfig.webSocketConstructor = LocalSocket
  neonConfig.pipelineConnect = false
  neonConfig.coalesceWrites = false
  const name = "media_test_" + randomUUID().replaceAll("-", "")
  const url =
    "postgresql://" +
    encodeURIComponent(process.env.PGUSER || process.env.USER || "postgres") +
    "@local.invalid/"
  process.env.DATABASE_URL = url + name
  process.env.LUMOX_API_KEY = "offline-only"
  const admin = new Client({ connectionString: url + "postgres" })
  let created = false
  before(async () => {
    await admin.connect()
    await admin.query("CREATE DATABASE " + name)
    created = true
    // Running the migration twice exercises the migration journal.
    await migrate(getDb(), { migrationsFolder: "drizzle" })
    await migrate(getDb(), { migrationsFolder: "drizzle" })
  })
  beforeEach(async () => {
    if (!created) throw new Error("Missing private test database")
    await getDb().execute(
      sql`truncate media_creation_pauses,media_parse_stats,provider_cost_adjustments,provider_operations,provider_daily_budgets,download_tasks,download_requests,daily_download_usage,media_parses,rate_limit_events`
    )
  })
  after(async () => {
    if (created) {
      await getDb().$client.end()
      await admin.query("DROP DATABASE " + name)
    }
    await admin.end()
  })
}
