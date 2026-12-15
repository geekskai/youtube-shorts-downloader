import { z } from "zod"
import { MediaError, lumoxError } from "./errors"
import { canonicalUrl, extensions, type Format, type Media, type MediaType } from "./formats"

const gateway = "https://api.lumoxtools.com/api/v1/apps/youtube-downloader/"
const id = z
  .union([z.string().trim().min(1).max(128), z.number().int().nonnegative()])
  .transform(String)
const mediaId = z.string().regex(/^[\w-]{11}$/)
const row = z.object({
  id,
  mime: z.string(),
  quality: z.string().trim().max(64).nullish(),
  size: z.number().nonnegative().nullish(),
  bitrate: z.number().nonnegative().nullish(),
  has_audio: z.boolean().nullish(),
})
const info = z.object({
  video_id: mediaId,
  kind: z.enum(["video", "short"]),
  title: z.string().nullish(),
  author: z.string().nullish(),
  thumbnail: z.string().nullish(),
  duration_sec: z.union([z.string(), z.number()]).nullish(),
  is_live: z.boolean(),
  videos: z.array(z.unknown()).nullish(),
  audios: z.array(z.unknown()).nullish(),
})

export function mimeType(value: string) {
  // Some creation responses and records retain a JSON-escaped separator after decoding.
  return value.split(";")[0].replaceAll("\\/", "/").trim().toLowerCase()
}

function normalizeFormats(values: unknown[] | null | undefined, type: MediaType) {
  const formats: Format[] = []
  for (const value of values ?? []) {
    const item = row.safeParse(value)
    if (!item.success) continue
    const f = item.data
    // A resolution-only row with an empty MIME returned an audio track for a video request.
    // Never let that ambiguous selection reach the paid creation endpoint.
    const mime = mimeType(f.mime)
    const extension = extensions[mime]
    if (!extension || !mime.startsWith(type + "/")) continue
    if (formats.some((x) => x.id === f.id)) continue
    // Live audio rows can omit quality and report bits/second. The API examples use kbps.
    const bitrate =
      f.bitrate && f.bitrate >= 10000 ? Math.round(f.bitrate / 1000) : f.bitrate || null
    const quality = f.quality && !/^unknown$/i.test(f.quality) ? f.quality : null
    if (type === "video" && !quality) continue
    // The API can return numeric zero for audio. Never infer a soundtrack from the container.
    formats.push({
      id: f.id,
      type,
      mime,
      extension,
      quality: quality ?? (bitrate ? bitrate + " kbps" : "Unknown"),
      bitrate,
      size: f.size || null,
      hasAudio: type === "audio" ? true : (f.has_audio ?? null),
    })
  }
  return formats
}

export function normalizeMedia(value: unknown, expectedId: string): Media {
  const parsed = info.safeParse(value)
  if (!parsed.success || parsed.data.video_id !== expectedId) throw new MediaError("service", 502)
  const data = parsed.data
  const duration = Number(data.duration_sec)
  const thumbnail = data.thumbnail || ""
  return {
    videoId: data.video_id,
    kind: data.kind,
    title: data.title?.trim() || "",
    author: data.author?.trim() || "",
    thumbnail: /^https:\/\/(?:i\.ytimg\.com|img\.youtube\.com)\//i.test(thumbnail) ? thumbnail : "",
    durationSeconds: Number.isFinite(duration) && duration > 0 ? duration : null,
    isLive: data.is_live,
    videos: normalizeFormats(data.videos, "video"),
    audios: normalizeFormats(data.audios, "audio"),
  }
}

// The gateway reports what the account paid, including VIP discounts. Reject
// malformed amounts (notably blank strings) so they cannot release a reservation.
function billedCredits(header: string | null, body: unknown) {
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  const gatewayCost = header !== null && /^\d+$/.test(header) ? Number(header) : undefined
  const reported = valid(body) ? body : undefined
  if (!valid(gatewayCost)) return { credits_cost: reported }
  if (reported !== undefined && reported !== gatewayCost) {
    console.warn("[media] billing mismatch", { gatewayCost, reported })
    return { credits_cost: gatewayCost, reported }
  }
  return { credits_cost: gatewayCost }
}

// No automatic POST retries. A dropped response may already represent a charged creation.
async function call(path: string, body?: object): Promise<unknown> {
  const token = process.env.LUMOX_API_KEY?.trim()
  if (!token) throw new MediaError("service", 503)
  const endpoint = path.split(/[/?]/)[0]
  try {
    const response = await fetch(gateway + path, {
      method: body ? "POST" : "GET",
      cache: "no-store",
      redirect: "error",
      headers: { "x-lumoxtools-apikey": token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(path.endsWith("/probe") ? 8000 : 30000),
    })
    const result = await response.json()
    if (!response.ok || result?.code !== 200 || result.data == null) {
      const code = Number(result?.code)
      console.error("[media] Lumox rejected request", { endpoint, code, status: response.status })
      throw lumoxError(code, Number(response.headers.get("retry-after")) * 1000)
    }
    if (body) {
      const balance = response.headers.get("x-lumox-balance")
      const billing = billedCredits(response.headers.get("x-lumox-cost"), result.data.credits_cost)
      console.info("[media] creation accepted", {
        cost: billing.credits_cost,
        requestId: response.headers.get("x-lumox-request-id"),
      })
      if (balance !== null && Number(balance) < Number(process.env.LUMOX_LOW_BALANCE ?? 100)) {
        console.warn("[media] Lumox balance below warning threshold")
      }
      return { ...result.data, ...billing }
    }
    return result.data
  } catch (error: unknown) {
    if (error instanceof MediaError) throw error
    console.error(
      "[media] Lumox transport failure",
      endpoint,
      error instanceof Error ? error.name : "unknown"
    )
    throw new MediaError(body ? "unknown" : "retry", 502)
  }
}

export async function parseMedia(input: string) {
  const canonical = canonicalUrl(input)
  if (!canonical) throw new MediaError("invalid_url")
  const data = await call("video/info?" + new URLSearchParams({ url: canonical.url }))
  const media = normalizeMedia(data, canonical.videoId)
  return { url: canonical.url, media }
}

const recordId = id.pipe(z.string().regex(/^\d+$/))
const fileUrl = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value)
    return url.protocol === "https:" && !url.username && !url.password
  })
const created = z.object({
  record_id: recordId,
  video_id: mediaId,
  quality_id: id,
  type: z.enum(["short", "video", "audio"]),
  credits_cost: z.number().optional(),
  reported: z.number().optional(),
  file: z.unknown(),
  mime: z.unknown(),
})

export type Selection = {
  url: string
  videoId: string
  type: "video" | "short" | "audio"
  format: Format
}

// A partially populated response may still provide proof of the record's ownership.
export class IncompleteRecord extends MediaError {
  constructor(
    readonly recordId: string,
    readonly cost?: number,
    readonly reported?: number
  ) {
    super("unknown", 502)
  }
}

export function matchesFormat(mime: string, format: Format) {
  const value = mimeType(mime)
  return value.startsWith(format.type + "/") && extensions[value] === format.extension
}

export async function createFile(choice: Selection) {
  const data = await call("download", {
    url: choice.url,
    type: choice.type,
    quality_id: choice.format.id,
  })
  const result = created.safeParse(data)
  if (!result.success) throw new MediaError("unknown", 502)
  const file = result.data
  if (
    file.video_id !== choice.videoId ||
    file.quality_id !== choice.format.id ||
    file.type !== choice.type
  ) {
    throw new MediaError("unknown", 502)
  }
  // Ownership and delivery are separate. An unusable file still has a paid
  // record, which is the only safe way to recover it on a shared account.
  const url = fileUrl.safeParse(file.file)
  if (
    !url.success ||
    typeof file.mime !== "string" ||
    !matchesFormat(file.mime, choice.format) ||
    file.credits_cost === undefined
  ) {
    throw new IncompleteRecord(file.record_id, file.credits_cost, file.reported)
  }
  return {
    recordId: file.record_id,
    url: url.data,
    cost: file.credits_cost,
    ...(file.reported === undefined ? {} : { reported: file.reported }),
  }
}

export async function probe(record: string) {
  const data = await call("download/" + recordId.parse(record) + "/probe")
  const result = z.object({ ready: z.boolean() }).safeParse(data)
  if (!result.success) throw new MediaError("retry", 502)
  return result.data.ready
}

const historyRow = z.object({
  id: recordId,
  video_id: mediaId,
  resource_type: z.string(),
  quality_id: id,
  created_at: z.string(),
  mime: z.string().nullish(),
  file_url: z.string().nullish(),
  status: z.number(),
  credits: z.number().nullish(),
})

// The token owns records for all users. Never return the list to a browser.
export async function records(videoId: string) {
  const data = await call(
    "records?" + new URLSearchParams({ video_id: videoId, page: "1", size: "20" })
  )
  const parsed = z.object({ list: z.array(historyRow) }).safeParse(data)
  if (!parsed.success) throw new MediaError("retry", 502)
  return parsed.data.list.filter((item) => item.video_id === videoId)
}
export function validFile(value: unknown) {
  return fileUrl.safeParse(value).success
}
