import { Pool } from "@neondatabase/serverless"
import { drizzle } from "drizzle-orm/neon-serverless"

// Each transaction checks out its own Neon connection. Never hold a transaction
// across a Lumox call or substitute process-local counters during an outage.
function open(connectionString: string) {
  const pool = new Pool({
    connectionString,
    max: 5,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 5000,
  })
  pool.on("error", (error) => console.error("[db] idle connection failed", error.name))
  return drizzle(pool)
}

let database: ReturnType<typeof open> | undefined
export function getDb() {
  const url = process.env.DATABASE_URL?.trim()
  if (!url) throw new Error("DATABASE_URL required")
  return (database ??= open(url))
}

// A lost COMMIT acknowledgement cannot be resolved using the suspect session.
export async function withRecoveryConnection<T>(fn: (db: ReturnType<typeof open>) => Promise<T>) {
  const connectionString = process.env.DATABASE_URL?.trim()
  if (!connectionString) throw new Error("DATABASE_URL required")
  const independent = open(connectionString)
  try {
    return await fn(independent)
  } finally {
    await independent.$client.end()
  }
}
