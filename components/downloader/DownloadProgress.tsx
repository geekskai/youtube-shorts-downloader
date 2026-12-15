"use client"
import { useEffect, useState } from "react"
import { useTranslations } from "next-intl"
import type { useMediaDownloader } from "@/hooks/useMediaDownloader"
import { clock } from "./shared"

const secondary =
  "min-h-12 rounded-xl border border-white/15 px-4 text-sm focus-visible:ring-2 focus-visible:ring-primary-300"

export function ProgressBar({ label, percent }: { label: string; percent?: number }) {
  // An omitted aria-valuenow conveys indeterminate progress to assistive technology.
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuenow={percent}
      className="h-2 w-full overflow-hidden rounded-full bg-slate-700"
    >
      <div
        className={
          "h-full origin-left rounded-full bg-gradient-to-r from-primary-500 to-cyan-400" +
          (percent === undefined ? " mx-auto w-1/3 motion-safe:animate-pulse" : "")
        }
        style={percent === undefined ? undefined : { transform: "scaleX(" + percent / 100 + ")" }}
      />
    </div>
  )
}

export function ParseProgress({
  started,
  stop,
  retry,
}: {
  started: number
  stop: () => void
  retry: () => void
}) {
  const t = useTranslations("MediaDownloader")
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 300)
    return () => clearInterval(timer)
  }, [started])
  const elapsed = now - started
  const label = t(elapsed >= 8000 ? "slowParse" : elapsed >= 3000 ? "formats" : "fetch")
  return (
    <div className="space-y-3 text-center" aria-busy="true">
      <p role="status">{label}</p>
      {elapsed >= 300 && <ProgressBar label={label} />}
      {elapsed >= 15000 && (
        <div className="flex flex-wrap justify-center gap-2">
          <button className={secondary} onClick={stop}>
            {t("stop")}
          </button>
          <button className={secondary} onClick={retry}>
            {t("retry")}
          </button>
        </div>
      )}
    </div>
  )
}

export function DownloadProgress({
  model,
  primary,
}: {
  model: ReturnType<typeof useMediaDownloader>
  primary: string
}) {
  const { task, stopped, pause, checkAgain, elapsed, retryIn, checking } = model.job
  const t = useTranslations("MediaDownloader")
  let key = "preparing"
  if (elapsed >= 30000) key = "slow"
  if (task?.status === "creating") key = elapsed >= 10000 ? "slowCreate" : "creating"
  if (task?.status === "reconciling") key = "checking"
  if (stopped) key = "paused"
  const label = t(key)
  return (
    <div className="space-y-3 text-center">
      <p role="status" className="font-semibold text-primary-200">
        {label}
      </p>
      {!stopped && <ProgressBar label={label} />}
      <p className="text-sm text-slate-300">
        {t(stopped ? "pausedHint" : elapsed >= 30000 ? "slowHint" : "hint")}
      </p>
      <p className="text-xs tabular-nums text-slate-300" aria-live="off">
        {t("elapsed", { time: clock(elapsed) })}
      </p>
      {stopped ? (
        <button
          className={primary}
          disabled={checking || retryIn > 0}
          onClick={() => void checkAgain()}
        >
          {retryIn > 0 ? t("retryIn", { seconds: retryIn }) : t(checking ? "checking" : "again")}
        </button>
      ) : (
        <button type="button" className={secondary} onClick={pause}>
          {t("stop")}
        </button>
      )}
    </div>
  )
}
