import { defineConfig } from "drizzle-kit"

// Use the direct endpoint for DDL. Generating migrations never needs a live database.
const url = process.env.DATABASE_URL_UNPOOLED
export default defineConfig({
  schema: "./lib/db/schema.ts",
  out: "./drizzle",
  dialect: "postgresql",
  ...(url ? { dbCredentials: { url } } : {}),
})
