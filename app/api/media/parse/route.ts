import type { NextRequest } from "next/server"
export const runtime = "nodejs"
export const dynamic = "force-dynamic"
import { randomUUID } from "node:crypto"
import { z } from "zod"
import { api, input } from "@/lib/media/http"
import { parseMedia } from "@/lib/media/lumox"
import { rateLimit, saveParse } from "@/lib/media/store"

export function POST(req: NextRequest) {
  return api(req, async (owner) => {
    const { url } = await input(req, z.object({ url: z.string().trim().min(1).max(2048) }))
    await rateLimit("parse:" + owner, 30)
    await rateLimit("free", 500)
    const parsed = await parseMedia(url)
    const media = { ...parsed.media, parseId: randomUUID() }
    // Persist the trusted selection so the browser cannot substitute URLs or quality IDs.
    await saveParse(owner, { media, url: parsed.url })
    return media
  })
}
