import { dailySummary } from "../lib/media/monitor"
import { readFileSync } from "node:fs"
import { getDb } from "../lib/db/client"
import { applyConfirmedCost } from "../lib/media/provider"
import { evidence, listCostReviews, resolveUnsettled } from "../lib/media/review"

// Read-only by default. --after owner:taskId and --task taskId never fetch
// provider data. Both write commands require independently verified JSON on
// stdin. --resolve supplies first evidence; --apply adjusts a settled record.
async function review() {
  const db = getDb()
  try {
    const [command, value, ...extra] = process.argv.slice(2)
    if (extra.length) throw new Error("Unexpected arguments")
    // A manual report never sends an alert or changes the ledger.
    if (command === "--summary") {
      console.table([await dailySummary(value)])
      return
    }
    if (command === "--apply" || command === "--resolve") {
      if (value !== undefined) throw new Error("Supply evidence on stdin")
      const data: unknown = JSON.parse(readFileSync(0, "utf8"))
      const result =
        command === "--resolve"
          ? await resolveUnsettled(data)
          : await applyConfirmedCost(evidence.parse(data))
      console.log(result)
      if (result === "review") process.exitCode = 1
      return
    }
    if (command && (!["--after", "--task"].includes(command) || !value))
      throw new Error("Invalid query")
    const result = await listCostReviews(
      command === "--task" ? { taskId: value } : { after: value }
    )
    console.table(result.rows)
    if (result.next) console.log("--after", result.next)
  } finally {
    await db.$client.end()
  }
}

review().catch((error: unknown) => {
  console.error("Cost review failed", error instanceof Error ? error.name : "unknown")
  process.exitCode = 1
})
