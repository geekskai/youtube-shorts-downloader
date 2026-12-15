"use client"
import { track } from "@/components/downloader/events"
import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import { Download, Share2, Play } from "lucide-react"
import { MAX_SHARE_BYTES, type Format } from "@/lib/media/formats"
import { downloadFileWithProgress, type Transfer } from "./downloadFileWithProgress"
import { ProgressBar } from "./DownloadProgress"
import { formatBytes, shareLabel } from "./shared"

export function SaveFile({
  url,
  primary,
  title,
  format,
}: {
  url: string
  primary: string
  title: string
  format: Format
}) {
  const t = useTranslations("MediaDownloader")
  const [sent, setSent] = useState(false)
  const [transfer, setTransfer] = useState<Transfer>()
  const [canShare, setCanShare] = useState(false)
  const [file, setFile] = useState<File>()
  const [localUrl, setLocalUrl] = useState("")
  const [canPreview, setCanPreview] = useState(false)
  const [error, setError] = useState(false)
  const [ios, setIos] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const name = title.replace(/[\\/:*?"<>|]+/g, "_").slice(0, 90) + "." + format.extension
  useEffect(() => {
    setCanPreview(false)
    if (!format.size || format.size > MAX_SHARE_BYTES) return
    // A native attachment may work without CORS. Only offer in-page transfers when
    // the browser can read the response and the server confirms the expected media.
    const check = new AbortController()
    const timeout = setTimeout(() => check.abort(), 5000)
    async function checkPreview() {
      try {
        const response = await fetch(url, {
          method: "HEAD",
          credentials: "omit",
          referrerPolicy: "no-referrer",
          signal: check.signal,
        })
        const mime = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase()
        const size = Number(response.headers.get("content-length"))
        if (!check.signal.aborted && response.ok && mime === format.mime && size <= MAX_SHARE_BYTES)
          setCanPreview(true)
      } catch (error: unknown) {
        if (!check.signal.aborted)
          console.info("[media] native save only", error instanceof Error ? error.name : "unknown")
      } finally {
        clearTimeout(timeout)
      }
    }
    void checkPreview()
    return () => {
      clearTimeout(timeout)
      check.abort()
    }
  }, [format, url])
  useEffect(() => {
    setIos(
      /iPhone|iPod|iPad/.test(navigator.userAgent) ||
        (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
    )
    setCanShare(
      canPreview &&
        typeof navigator.share === "function" &&
        !!navigator.canShare?.({ files: [new File([""], name, { type: format.mime })] })
    )
    return () => controller.current?.abort()
  }, [name, format, canPreview])
  useEffect(() => {
    if (!file) return
    // Preview and Save reuse the same bytes. Drop the object URL when leaving the task.
    const objectUrl = URL.createObjectURL(file)
    setLocalUrl(objectUrl)
    return () => URL.revokeObjectURL(objectUrl)
  }, [file])
  useEffect(() => {
    if (!transfer?.speed) return
    const timer = setTimeout(
      () => setTransfer({ ...transfer, eta: undefined, speed: undefined }),
      2000
    )
    return () => clearTimeout(timer)
  }, [transfer])

  // Preparing may outlive the first user gesture. A second explicit click invokes native share.
  async function previewOrShare() {
    if (file) {
      try {
        await navigator.share({ files: [file] })
      } catch (reason: unknown) {
        console.info("[media] share closed", reason instanceof Error ? reason.name : "unknown")
        if (!(reason instanceof Error && reason.name === "AbortError")) setError(true)
      }
      return
    }
    const abort = new AbortController()
    controller.current = abort
    setTransfer({ loaded: 0 })
    try {
      const blob = await downloadFileWithProgress(url, format, abort.signal, setTransfer)
      track("download_transfer_completed", { format: format.extension })
      const ready = new File([blob], name, { type: blob.type })
      setCanShare(canShare && navigator.canShare({ files: [ready] }))
      setFile(ready)
    } catch (reason: unknown) {
      console.info(
        "[media] preview file not received",
        reason instanceof Error ? reason.name : "unknown"
      )
      if (!abort.signal.aborted) setError(true)
      setTransfer(undefined)
    } finally {
      controller.current = null
    }
  }
  return (
    <div className="space-y-3 text-center">
      <a
        href={localUrl || url}
        referrerPolicy="no-referrer"
        target="_blank"
        rel="noopener noreferrer"
        download={name}
        className={primary}
        onClick={() => {
          track("download_save_requested", { format: format.extension, type: format.type })
          setSent(true)
        }}
      >
        <Download size={18} aria-hidden />
        {t(sent ? "saveAgain" : "save")}
      </a>
      {sent && <p role="status">{t("sent")}</p>}
      <p className="text-sm leading-6 text-slate-300">{t(ios ? "ios" : "browser")}</p>
      {localUrl &&
        (format.type === "audio" ? (
          <audio className="w-full" aria-label={t("preview")} controls src={localUrl} />
        ) : (
          <video
            className="mx-auto max-h-72 w-full rounded-xl"
            aria-label={t("preview")}
            playsInline
            controls
            src={localUrl}
          />
        ))}
      {error ? (
        <p role="alert">{t("shareError")}</p>
      ) : (
        canPreview && (
          <>
            {transfer && (
              <div className="space-y-2">
                {file ? (
                  <p role="status">{t("received")}</p>
                ) : (
                  <ProgressBar label={t("receiving")} percent={transfer.percent} />
                )}
                <p className="text-xs tabular-nums">
                  {transfer.percent !== undefined && transfer.percent + "% · "}
                  {formatBytes(transfer.loaded)}
                  {transfer.total ? " / " + formatBytes(transfer.total) : ""}
                  {transfer.speed ? " · " + formatBytes(transfer.speed) + "/s" : ""}
                  {transfer.eta ? " · " + t("eta", { seconds: transfer.eta }) : ""}
                </p>
              </div>
            )}
            {(!file || canShare) && (
              <button
                type="button"
                className="inline-flex min-h-12 items-center gap-2 rounded-xl border border-white/20 px-4 text-sm"
                onClick={() =>
                  transfer && !file ? controller.current?.abort() : void previewOrShare()
                }
              >
                {file ? <Share2 size={16} aria-hidden /> : <Play size={16} aria-hidden />}
                {t(shareLabel(!!file, !!transfer, canShare))}
              </button>
            )}
          </>
        )
      )}
    </div>
  )
}
