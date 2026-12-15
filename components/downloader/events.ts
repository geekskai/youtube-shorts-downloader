type EventName =
  | "media_parse_start"
  | "media_parse_success"
  | "media_parse_failed"
  | "media_type_selected"
  | "media_format_selected"
  | "download_clicked"
  | "download_task_created"
  | "download_task_reused"
  | "download_wait_15s"
  | "download_wait_30s"
  | "download_wait_60s"
  | "download_wait_stopped"
  | "download_task_ready"
  | "download_save_requested"
  | "download_transfer_completed"
  | "download_failed"
  | "download_quota_exhausted"

type Properties = {
  type?: string
  format?: string
  quality?: string
  elapsedMs?: number
  reason?: string
}
type Analytics = {
  umami?: { track: (name: string, data: Properties) => Promise<unknown> | void }
  clarity?: (method: "event", name: string) => void
}

// No input URLs, task identifiers, media titles, or signed file URLs. Analytics failure
// must never turn a successful download into a retry.
export function track(name: EventName, data: Properties = {}) {
  const analytics = window as Window & Analytics
  try {
    const sent = analytics.umami?.track(name, data)
    if (sent) void sent.catch(() => console.warn("[media] analytics unavailable"))
    if (window.__clarityInitialized) analytics.clarity?.("event", name)
  } catch (error: unknown) {
    console.warn("[media] event unavailable", error instanceof Error ? error.name : "unknown")
  }
}
