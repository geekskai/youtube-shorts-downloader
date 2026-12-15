import type { NextRequest } from "next/server"
export const runtime = "nodejs"
export const dynamic = "force-dynamic"
import { api, uuid } from "@/lib/media/http"
import { checkTask, restore } from "@/lib/media/tasks"

export function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  return api(req, async (owner) => {
    const { id } = await ctx.params
    const key = uuid.parse(id)
    if (req.nextUrl.searchParams.get("restore") === "1") return restore(owner, key)
    return checkTask(owner, key)
  })
}
