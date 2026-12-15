import type { NextRequest } from "next/server"
export const runtime = "nodejs"
export const dynamic = "force-dynamic"
import { api, uuid } from "@/lib/media/http"
import { getFile } from "@/lib/media/tasks"

export function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return api(req, async (owner) => {
    const { id } = await ctx.params
    const key = uuid.parse(id)
    return getFile(owner, key)
  })
}
