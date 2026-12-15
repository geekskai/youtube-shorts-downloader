import type { NextRequest } from "next/server"
export const runtime = "nodejs"
export const dynamic = "force-dynamic"
import { api } from "@/lib/media/http"
import { readQuota } from "@/lib/media/tasks"

export function GET(req: NextRequest) {
  return api(req, readQuota, true)
}
