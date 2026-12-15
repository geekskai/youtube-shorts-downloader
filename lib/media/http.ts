import { createHmac, randomUUID, timingSafeEqual } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { z } from "zod"
import { MediaError } from "./errors"

const cookieName = "media_identity"
function signature(id: string) {
  const key = process.env.MEDIA_COOKIE_SECRET
  if (!key || key.length < 32) throw new MediaError("service", 503)
  return createHmac("sha256", key).update(id).digest("hex")
}
function identity(req: NextRequest) {
  const value = req.cookies.get(cookieName)?.value
  if (!value || !/^[0-9a-f-]{36}\.[0-9a-f]{64}$/.test(value)) return null
  const [id, mac] = value.split(".")
  return timingSafeEqual(Buffer.from(mac), Buffer.from(signature(id))) ? id : null
}

export const uuid = z.string().uuid()
export async function input<T extends z.ZodTypeAny>(
  req: NextRequest,
  schema: T
): Promise<z.infer<T>> {
  if (!req.headers.get("content-type")?.startsWith("application/json"))
    throw new MediaError("invalid_format")
  const data = await req.text()
  if (data.length > 4096) throw new MediaError("invalid_format")
  try {
    return schema.parse(JSON.parse(data))
  } catch (error: unknown) {
    if (error instanceof SyntaxError || error instanceof z.ZodError)
      throw new MediaError("invalid_format")
    throw error
  }
}

function json(data: unknown, status = 200) {
  return NextResponse.json(data, {
    status,
    headers: {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
    },
  })
}

// Log a fixed operation name only. A raw path or query can include a
// private download handle or a signed URL even for rejected requests.
function operationName(req: NextRequest) {
  const path = req.nextUrl.pathname
  if (path === "/api/media/parse") return "parse"
  if (path === "/api/media/quota") return "quota"
  if (path === "/api/media/downloads") return "create"
  if (path.endsWith("/file")) return "file"
  return req.nextUrl.searchParams.get("restore") === "1" ? "restore" : "status"
}

// Only the quota bootstrap may mint an identity. A missing cookie on POST must never
// start a paid job that the same browser cannot subsequently reclaim.
export async function api(
  req: NextRequest,
  handler: (owner: string) => Promise<unknown>,
  bootstrap = false
) {
  try {
    const origin = req.headers.get("origin")
    if (
      (origin &&
        origin !== req.nextUrl.origin &&
        new URL(origin).host !== req.headers.get("host")) ||
      req.headers.get("sec-fetch-site") === "cross-site"
    )
      throw new MediaError("restricted", 403)
    const session = identity(req)
    // Tabs without shared storage cannot serialize first visits. An existing-only
    // quota read must never replace the cookie or initialize a second ledger.
    if (!session && (!bootstrap || req.headers.get("x-media-existing") === "1")) {
      throw new MediaError("conflict", 409)
    }
    const owner = session ?? randomUUID()
    // The tag cannot authenticate a request. It prevents an old tab from
    // charging a different ledger if the HttpOnly cookie has been replaced.
    const tag = signature("session:" + owner)
    const expected = req.headers.get("x-media-session")
    if (expected && expected !== tag) throw new MediaError("conflict", 409)
    const result = await handler(owner)
    const response = json(result)
    if (bootstrap) response.headers.set("x-media-session", tag)
    if (!session) {
      // A Set-Cookie response is not proof the browser accepted this identity.
      response.headers.set("x-media-created", "1")
      response.cookies.set(cookieName, owner + "." + signature(owner), {
        httpOnly: true,
        secure: process.env.NODE_ENV === "production" || req.nextUrl.protocol === "https:",
        sameSite: "lax",
        path: "/",
        maxAge: 365 * 86400,
      })
    }
    return response
  } catch (error: unknown) {
    const reason = error instanceof MediaError ? error : new MediaError("service", 503)
    const log = reason.status >= 500 ? console.error : console.warn
    log("[media] request failed", {
      operation: operationName(req),
      code: reason.code,
      status: reason.status,
    })
    const response = json({ error: reason.code, retryAfterMs: reason.retryAfterMs }, reason.status)
    if (reason.retryAfterMs > 0)
      response.headers.set("Retry-After", String(Math.ceil(reason.retryAfterMs / 1000)))
    return response
  }
}
