import type { NextRequest } from "next/server"
export const runtime = "nodejs"
export const dynamic = "force-dynamic"
import { z } from "zod"
import { api, input, uuid } from "@/lib/media/http"
import { startDownload } from "@/lib/media/tasks"

const selection = z
  .object({
    requestId: uuid,
    parseId: uuid,
    type: z.enum(["audio", "video"]),
    formatId: z.string().min(1).max(128),
  })
  .strict()

export function POST(req: NextRequest) {
  return api(req, async (owner) => {
    const choice = await input(req, selection)
    return startDownload(owner, choice)
  })
}
