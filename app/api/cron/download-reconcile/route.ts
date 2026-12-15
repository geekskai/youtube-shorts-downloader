import { reconcileDownloads } from "@/lib/media/provider"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

// Continue settling previous charges while new creation is disabled. No
// download POST or payment operation is available through this endpoint.
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret) {
    return new Response(null, { status: 401 })
  }
  try {
    const result = await reconcileDownloads()
    return Response.json(result, { status: result.failed ? 503 : 200 })
  } catch (error: unknown) {
    console.error("[media] scan failed", error instanceof Error ? error.name : "unknown")
    return new Response(null, { status: 503 })
  }
}
