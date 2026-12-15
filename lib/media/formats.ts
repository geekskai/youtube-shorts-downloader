import { parseYouTubeUrl } from "@/utils/parse-url"

export type Entry = "home" | "video" | "mp4" | "webm" | "audio" | "mp3"
export type MediaType = "video" | "audio"
export type Format = {
  id: string
  type: MediaType
  mime: string
  extension: string
  quality: string
  bitrate: number | null
  size: number | null
  hasAudio: boolean | null
}
export type Media = {
  videoId: string
  kind: "video" | "short"
  title: string
  author: string
  thumbnail: string
  durationSeconds: number | null
  isLive: boolean
  videos: Format[]
  audios: Format[]
}
export type ParsedMedia = Media & { parseId: string }
export const MAX_FILE_BYTES = 500 * 1024 * 1024
export const MAX_SHARE_BYTES = 25 * 1024 * 1024
export const extensions: Record<string, string> = {
  "video/mp4": "mp4",
  "video/webm": "webm",
  "video/quicktime": "mov",
  "audio/mp4": "m4a",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/mpeg": "mp3",
  "audio/webm": "webm",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/flac": "flac",
}

// Discard query tracking and user-supplied hosts before forwarding a link to Lumox.
export function canonicalUrl(input: string) {
  const parsed = parseYouTubeUrl(input)
  if (!parsed) return null
  const prefix = parsed.kind === "shorts" ? "shorts/" : "watch?v="
  return { videoId: parsed.videoId, url: "https://www.youtube.com/" + prefix + parsed.videoId }
}

// Missing or zero bytes are not estimates. Let Lumox decide on creation
// without an extra lookup. Only reject an explicitly oversized selection.
export function tooLarge(format: Format) {
  return format.size !== null && format.size > MAX_FILE_BYTES
}

// Keep the selected format and common HD choices visible on small screens. All other
// formats, including oversized ones, remain accessible in the expanded list.
export function compactFormats(items: Format[], selected?: Format) {
  const priority = (item: Format) => {
    if (item.id === selected?.id) return 0
    if (tooLarge(item)) return 10
    const sameContainer = item.extension === selected?.extension
    const hd = /^(720|1080)p/i.test(item.quality)
    return 1 + (sameContainer ? 0 : 2) + (hd ? 0 : 1) + (item.hasAudio === false ? 4 : 0)
  }
  return [...items].sort((a, b) => priority(a) - priority(b)).slice(0, 3)
}

export function preferredFormat(entry: Entry, type: MediaType, formats: Format[], mobile: boolean) {
  const usable = formats.filter((f) => !tooLarge(f))
  if (type === "audio") {
    if (entry === "mp3") return usable.find((f) => f.extension === "mp3")
    return (
      usable.find((f) => f.extension === "m4a") ??
      usable.find((f) => f.extension === "mp3") ??
      usable[0]
    )
  }
  const extension = entry === "webm" ? "webm" : "mp4"
  const target = mobile ? 720 : 1080
  const rank = (f: Format) => {
    const height = Number(/^(\d+)p/i.exec(f.quality)?.[1])
    if (!height) return Infinity
    return height <= target ? target - height : height + target
  }
  // Do not silently substitute another container on a format-specific landing page.
  return usable
    .filter((f) => f.extension === extension && f.hasAudio !== false)
    .sort(
      (a, b) => Number(b.hasAudio === true) - Number(a.hasAudio === true) || rank(a) - rank(b)
    )[0]
}
