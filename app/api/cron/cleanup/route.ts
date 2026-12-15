import { reportPreviousDay } from "@/lib/media/monitor"
import { cleanExpiredMedia } from "@/lib/media/store"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Vercel Cron supplies the bearer token. Missing configuration must never
// turn retention maintenance into a public endpoint.
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret) {
    return new Response(null, { status: 401 })
  }
  try {
    // Report from permanent ledger data, even after temporary files expire.
    await cleanExpiredMedia()
    await reportPreviousDay()
    return new Response(null, { status: 204 })
  } catch (error: unknown) {
    console.error("[media] cleanup failed", error instanceof Error ? error.name : "unknown")
    return new Response(null, { status: 503 })
  }
}
