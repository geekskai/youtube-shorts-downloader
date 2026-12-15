"use client"
import { track } from "@/components/downloader/events"
import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"
import {
  ClipboardPaste,
  Link2,
  LoaderCircle,
  Download,
  Music2,
  Video,
  X,
  ChevronDown,
  CheckCircle2,
} from "lucide-react"
import { useMediaDownloader } from "@/hooks/useMediaDownloader"
import {
  canonicalUrl,
  compactFormats,
  tooLarge,
  type Entry,
  type Format,
} from "@/lib/media/formats"
import { formatBytes, clock, downloadLabel } from "./shared"
import { DownloadProgress, ParseProgress } from "./DownloadProgress"
import { SaveFile } from "./SaveFile"

const themes: Record<Entry, string> = {
  home: "from-primary-600 to-primary-700 shadow-primary-900/30",
  mp4: "from-violet-600 to-purple-700 shadow-violet-900/30",
  webm: "from-teal-700 to-emerald-700 shadow-teal-900/30",
  video: "from-cyan-700 to-blue-700 shadow-cyan-900/30",
  audio: "from-emerald-700 to-violet-700 shadow-emerald-900/30",
  mp3: "from-amber-700 to-orange-800 shadow-amber-900/30",
}
const button =
  "inline-flex min-h-12 touch-manipulation items-center justify-center gap-2 rounded-xl px-3 text-sm font-semibold transition hover:brightness-110 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-200 disabled:cursor-not-allowed disabled:opacity-60 motion-reduce:transition-none"
type Model = ReturnType<typeof useMediaDownloader>

function Options({ model, primary }: { model: Model; primary: string }) {
  const t = useTranslations("MediaDownloader")
  const { media, type, format, quota, job, reusable } = model
  const [more, setMore] = useState(false)
  if (!media) return null
  const items = type === "audio" ? media.audios : media.videos
  const choices = compactFormats(items, format)
  const target = type === "audio" ? "MP3" : model.entry === "webm" ? "WebM" : "MP4"
  const remaining = quota?.remaining ?? 0
  // A creation cooldown must not prevent opening a valid task.
  const retryIn = reusable ? 0 : job.retryIn
  const label = downloadLabel(retryIn, !!reusable, !!format)
  const enabled = format && !media.isLive && !tooLarge(format) && (remaining > 0 || reusable)
  return (
    <>
      <div
        role="group"
        aria-label={t("type")}
        className="grid grid-cols-2 gap-2 rounded-2xl border border-white/10 bg-slate-950/60 p-1"
      >
        {(["video", "audio"] as const).map((mode) => (
          <button
            key={mode}
            type="button"
            aria-pressed={mode === type}
            onClick={() => {
              setMore(false)
              track("media_type_selected", { type: mode })
              model.selectType(mode)
            }}
            className={
              button +
              (mode === type ? " bg-slate-700 text-white" : " text-slate-300 hover:bg-slate-800")
            }
          >
            {mode === "video" ? <Video size={18} aria-hidden /> : <Music2 size={18} aria-hidden />}
            {t(mode)}
          </button>
        ))}
      </div>
      {media.isLive ? (
        <p role="status">{t("live")}</p>
      ) : (
        <fieldset className="min-w-0 space-y-2">
          <legend className="text-sm font-semibold text-slate-200">
            {t(type === "audio" ? "sound" : "quality")}
          </legend>
          {!items.length ? (
            <div className="space-y-2">
              <p role="status">
                {t(media.audios.length || media.videos.length ? "none" : "unconfirmed")}
              </p>
              <button
                type="button"
                className={button + " w-full bg-slate-800"}
                disabled={!!model.lockedUntil}
                onClick={() => void model.parse(model.url)}
              >
                {model.parseRetryIn ? t("retryIn", { seconds: model.parseRetryIn }) : t("recheck")}
              </button>
            </div>
          ) : !format ? (
            <p className="text-sm text-amber-200">
              {items.every(tooLarge)
                ? t("tooLarge")
                : items.some((item) => item.extension === target.toLowerCase())
                  ? t("select")
                  : t("alternative", { format: target })}
            </p>
          ) : null}
          {(more ? items : choices).map((item) => (
            <FormatRow
              key={item.id}
              item={item}
              selected={item.id === format?.id}
              choose={() => {
                track("media_format_selected", {
                  format: item.extension,
                  quality: item.quality,
                  type: item.type,
                })
                model.setFormat(item)
              }}
            />
          ))}
          {items.length > 3 && (
            <button
              type="button"
              aria-expanded={more}
              onClick={() => setMore(!more)}
              className={button + " w-full text-primary-200 hover:bg-white/5"}
            >
              {t(more ? "less" : "more")}{" "}
              <ChevronDown aria-hidden size={16} className={more ? "rotate-180" : ""} />
            </button>
          )}
        </fieldset>
      )}
      {!media.isLive && items.length > 0 && (
        <>
          <button
            type="button"
            disabled={!enabled || retryIn > 0}
            className={primary}
            onClick={() => void model.start()}
          >
            <Download size={18} aria-hidden />
            {t(label, {
              seconds: retryIn,
              format: format?.extension.toUpperCase() ?? "",
              quality: format?.quality ?? "",
            })}
          </button>
          {enabled && (
            <p className="text-center text-xs text-slate-300">{t(reusable ? "reuse" : "uses")}</p>
          )}
        </>
      )}
    </>
  )
}

const resolutionLabels: Record<string, string> = {
  "2160p": "ultraHd",
  "1440p": "quadHd",
  "1080p": "fullHd",
  "720p": "hd",
  "480p": "sd",
  "360p": "dataSaver",
}

function FormatRow({
  item,
  selected,
  choose,
}: {
  item: Format
  selected: boolean
  choose: () => void
}) {
  const t = useTranslations("MediaDownloader")
  const disabled = tooLarge(item)
  const label =
    item.type === "video" && Object.hasOwn(resolutionLabels, item.quality)
      ? t(resolutionLabels[item.quality])
      : null
  return (
    <label
      className={
        "flex min-h-14 items-center gap-3 rounded-xl border p-3 text-sm focus-within:ring-2 focus-within:ring-primary-300 " +
        (selected ? "border-primary-400 bg-primary-500/10" : "border-white/10 bg-slate-950/30") +
        (disabled ? " cursor-not-allowed" : " cursor-pointer hover:border-primary-300/50")
      }
    >
      <input
        name="media-format"
        type="radio"
        className="h-4 w-4 shrink-0 border-slate-400 bg-slate-900 text-primary-400"
        checked={selected}
        disabled={disabled}
        onChange={choose}
      />
      <span className="min-w-0 flex-1 break-words font-semibold">
        {item.quality}{" "}
        <span className="ml-1 text-xs uppercase text-slate-300">{item.extension}</span>
        {label && <small className="ml-1 text-primary-200">{label}</small>}
        {item.type === "audio" && item.bitrate && !/kbps/i.test(item.quality) && (
          <span> · {item.bitrate} kbps</span>
        )}
        {item.hasAudio === false && <small className="block text-amber-200">{t("silent")}</small>}
        {disabled && <small className="block text-amber-200">{t("tooLarge")}</small>}
      </span>
      <span className="shrink-0 text-xs tabular-nums text-slate-300">
        {item.size ? "≈ " + formatBytes(item.size) : t("unknownSize")}
      </span>
    </label>
  )
}

function QuotaLine({ model }: { model: Model }) {
  const t = useTranslations("MediaDownloader")
  const { quota } = model
  const [now, setNow] = useState(0)
  useEffect(() => {
    if (!quota || quota.remaining) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [quota])
  if (!quota) return null
  const left = Math.max(0, Math.ceil((quota.resetAt - now) / 60000))
  return (
    <div className="text-center text-xs leading-5 text-slate-300">
      {quota.pending
        ? t("pending", { count: quota.remaining, pending: quota.pending })
        : t("quota", { count: quota.remaining })}
      {quota.remaining === 0 && now > 0 && (
        <p>{t("reset", { hours: Math.floor(left / 60), minutes: left % 60 })}</p>
      )}
    </div>
  )
}

export default function MediaDownloader({ entry }: { entry: Entry }) {
  const t = useTranslations("MediaDownloader")
  const model = useMediaDownloader(entry)
  const { media, job, url, parseStarted, initialized, failure } = model
  const input = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const primary = button + " w-full bg-gradient-to-r text-white shadow-lg " + themes[entry]
  const task = job.task
  const [manual, setManual] = useState(false)
  useEffect(() => {
    if (media && window.matchMedia("(max-width:767px)").matches) {
      panel.current?.scrollIntoView({
        block: "nearest",
        behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches
          ? "instant"
          : "smooth",
      })
    }
  }, [media])
  async function paste() {
    try {
      const value = (await navigator.clipboard.readText()).trim()
      setManual(false)
      if (!value) {
        input.current?.focus()
        return
      }
      await model.parse(value)
    } catch (error: unknown) {
      console.info("[media] manual paste required", error instanceof Error ? error.name : "unknown")
      setManual(true)
      input.current?.focus()
    }
  }
  return (
    <div className="w-full min-w-0 space-y-4 rounded-2xl border border-white/10 bg-slate-900/50 p-3.5 text-left text-sm text-slate-100 backdrop-blur-sm md:p-5 lg:p-6">
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (!parseStarted && !task && !media) void model.parse(url)
        }}
      >
        <label htmlFor="media-link" className="block font-semibold">
          {t("label")}
        </label>
        <div className="flex min-w-0 items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Link2
              size={18}
              aria-hidden
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400"
            />
            <input
              ref={input}
              id="media-link"
              type="text"
              value={url}
              inputMode="url"
              autoComplete="off"
              enterKeyHint="go"
              autoCapitalize="none"
              spellCheck={false}
              disabled={!initialized || !!task}
              onChange={(e) => {
                setManual(false)
                model.reset(e.target.value)
              }}
              onPaste={(e) => {
                const text = e.clipboardData.getData("text").trim()
                if (canonicalUrl(text)) {
                  e.preventDefault()
                  setManual(false)
                  void model.parse(text)
                }
              }}
              placeholder={t("placeholder")}
              data-clarity-mask="true"
              className="min-h-12 w-full rounded-xl border border-white/15 bg-slate-950/60 py-3 pl-10 pr-2 text-base text-white placeholder:text-slate-400 focus:border-primary-400 focus:ring-2 focus:ring-primary-400/50"
            />
          </div>
          {!task &&
            (url ? (
              <button
                className={button + " min-w-12 shrink-0 bg-slate-800"}
                aria-label={t("clear")}
                type="button"
                onClick={() => {
                  model.reset("")
                  input.current?.focus()
                }}
              >
                <X size={19} aria-hidden />
              </button>
            ) : (
              <button
                type="button"
                disabled={!initialized}
                onClick={() => void paste()}
                className={button + " border border-white/15 bg-slate-800 text-slate-100"}
              >
                <ClipboardPaste aria-hidden size={16} />
                {t("paste")}
              </button>
            ))}
        </div>
        {manual && <p role="status">{t("manual")}</p>}
        {!media && !parseStarted && (
          <button type="submit" className={primary} disabled={!initialized || !!model.lockedUntil}>
            {!initialized && (
              <LoaderCircle aria-hidden size={17} className="motion-safe:animate-spin" />
            )}
            {model.parseRetryIn ? t("retryIn", { seconds: model.parseRetryIn }) : t("options")}
          </button>
        )}
      </form>
      {!!parseStarted && (
        <ParseProgress
          started={parseStarted}
          stop={() => model.reset(url)}
          retry={() => void model.parse(url)}
        />
      )}
      {media && (
        <div ref={panel} className="min-w-0 scroll-mt-24 space-y-3">
          <article className="flex items-center gap-3 rounded-xl border border-primary-500/20 bg-gradient-to-br from-slate-950/90 via-slate-900/50 to-slate-950/90 p-3">
            {media.thumbnail && (
              <div
                className="h-16 w-20 shrink-0 rounded-lg bg-cover bg-center sm:w-28"
                style={{ backgroundImage: "url(" + JSON.stringify(media.thumbnail) + ")" }}
                aria-hidden
              />
            )}
            <div className="min-w-0">
              <h2 className="line-clamp-2 break-words text-sm font-semibold">
                {media.title || media.videoId}
              </h2>
              <p className="mt-1 truncate text-xs text-slate-300">
                {[media.author, media.durationSeconds && clock(media.durationSeconds * 1000)]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </article>
          {!task ? (
            <Options model={model} primary={primary} />
          ) : (
            <>
              <p className="text-center text-sm font-medium text-slate-200">
                {[
                  task.format.extension.toUpperCase(),
                  task.format.quality,
                  task.format.size && "≈ " + formatBytes(task.format.size),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
              {job.expired ? (
                <div className="space-y-3">
                  <p role="status">{t("expired")}</p>
                  <button
                    type="button"
                    className={primary}
                    disabled={!model.quota?.remaining}
                    onClick={() => void model.start()}
                  >
                    {t("generate")}
                  </button>
                </div>
              ) : task.status === "ready" ? (
                <>
                  <p
                    className="flex items-center justify-center gap-2 font-semibold text-primary-200"
                    role="status"
                  >
                    <CheckCircle2 size={18} />
                    {t("ready")}
                    {task.readyAt && (
                      <span className="text-xs tabular-nums">
                        {t("elapsed", { time: clock(job.elapsed) })}
                      </span>
                    )}
                  </p>
                  <div className="h-1.5 rounded-full bg-gradient-to-r from-primary-500 to-cyan-400" />
                  {job.file ? (
                    <SaveFile
                      url={job.file}
                      format={task.format}
                      primary={primary}
                      title={media.title || media.videoId}
                    />
                  ) : (
                    <button
                      className={primary}
                      disabled={!job.failure}
                      onClick={() => void job.refreshFile()}
                    >
                      {t(job.failure ? "retry" : "linking")}
                    </button>
                  )}
                  <p
                    className={
                      "text-center text-xs " +
                      (task.expiresAt - job.now < 60000 ? "text-amber-200" : "text-slate-300")
                    }
                  >
                    {task.expiresAt - job.now < 60000
                      ? t("expiring")
                      : t("expires", { time: clock(task.expiresAt - job.now) })}
                  </p>
                </>
              ) : job.waiting ? (
                <DownloadProgress model={model} primary={primary} />
              ) : (
                !failure && <p role="alert">{t("errors.retry")}</p>
              )}
              {(!job.waiting || job.stopped) && (
                <button
                  type="button"
                  className={button + " w-full text-primary-200 hover:bg-white/5"}
                  onClick={model.back}
                >
                  {t("back")}
                </button>
              )}
            </>
          )}
        </div>
      )}
      {failure && !job.expired && (
        <p
          role="alert"
          className="rounded-lg border border-amber-400/20 bg-amber-400/5 p-3 text-sm text-amber-100"
        >
          {t("errors." + failure)}
        </p>
      )}
      {model.canRetryRead && !model.lockedUntil && (
        <button type="button" className={button + " w-full bg-slate-800"} onClick={model.retryRead}>
          {t("retry")}
        </button>
      )}
      <QuotaLine model={model} />
    </div>
  )
}
