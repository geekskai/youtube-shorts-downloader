import { MAX_SHARE_BYTES, type Format } from "@/lib/media/formats"
import { MediaError } from "@/lib/media/errors"

export type Transfer = {
  loaded: number
  percent?: number
  speed?: number
  eta?: number
  total?: number
}

// Only small previews and shares use browser memory. Direct downloads stay in the browser's
// download manager. Limit actual bytes too, since upstream size estimates can be inaccurate.
export async function downloadFileWithProgress(
  url: string,
  format: Format,
  signal: AbortSignal,
  onProgress: (value: Transfer) => void
) {
  const response = await fetch(url, { signal, credentials: "omit", referrerPolicy: "no-referrer" })
  const mime = response.headers.get("content-type")?.toLowerCase().split(";")[0].trim()
  const length = Number(response.headers.get("content-length"))
  const total =
    Number.isSafeInteger(length) && length > 0 && !response.headers.get("content-encoding")
      ? length
      : undefined
  if (
    response.status !== 200 ||
    !response.body ||
    mime !== format.mime ||
    length > MAX_SHARE_BYTES
  ) {
    await response.body?.cancel()
    throw new MediaError("invalid_file")
  }
  const reader = response.body.getReader()
  const chunks: BlobPart[] = []
  let loaded = 0
  let lastBytes = 0
  let last = performance.now()
  let speed: number | undefined
  try {
    for (;;) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      loaded += chunk.value.byteLength
      if (loaded > MAX_SHARE_BYTES || (total && loaded > total))
        throw new MediaError("invalid_file")
      chunks.push(chunk.value.slice())
      const now = performance.now()
      if (now - last >= 500) {
        const sample = ((loaded - lastBytes) * 1000) / (now - last)
        speed = speed ? speed * 0.7 + sample * 0.3 : sample
        last = now
        lastBytes = loaded
      }
      onProgress({
        loaded,
        total,
        speed,
        percent: total ? Math.min(99, Math.floor((loaded * 100) / total)) : undefined,
        eta: total && speed ? Math.ceil((total - loaded) / speed) : undefined,
      })
    }
  } finally {
    await reader.cancel()
  }
  if (!loaded || (total && loaded !== total)) throw new MediaError("invalid_file")
  const blob = new Blob(chunks, { type: mime })
  const start = await blob.slice(0, 64).text()
  if (/^\s*(?:<|\{|\[)/.test(start)) throw new MediaError("invalid_file")
  // EOF confirms receipt, but cannot supply a missing byte denominator.
  onProgress({ loaded, total, percent: total ? 100 : undefined })
  return blob
}
