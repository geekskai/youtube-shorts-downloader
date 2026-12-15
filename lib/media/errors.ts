const publicFailures = [
  "invalid_url",
  "invalid_format",
  "unavailable",
  "restricted",
  "service",
  "busy",
  "limit",
  "expired",
  "pending",
  "offline",
  "timeout",
  "invalid_response",
  "invalid_file",
  "conflict",
  "retry",
  "unknown",
] as const
export type Failure = (typeof publicFailures)[number]

// A proxy may return an arbitrary error string. Never log or translate it.
export function isFailure(value: unknown): value is Failure {
  return publicFailures.some((code) => code === value)
}

// Only these public codes cross the API boundary. Provider messages may contain signed URLs.
export class MediaError extends Error {
  constructor(
    readonly code: Failure,
    readonly status = 400,
    readonly retryAfterMs = 0
  ) {
    super(code)
  }
}

export function lumoxError(code: number, retryMs: number) {
  switch (code) {
    case 40001:
      return new MediaError("invalid_format")
    case 40404:
      return new MediaError("invalid_url")
    case 40401:
      return new MediaError("unavailable", 404)
    case 40403:
      return new MediaError("restricted", 403)
    case 42900:
      return new MediaError("busy", 429, retryMs || 5000)
    case 50002:
      return new MediaError("busy", 503, retryMs || 3000)
    case 50001:
    case 50003:
    case 40072:
      return new MediaError("retry", 502)
    case 40020:
    case 40070:
    case 40071:
    case 40110:
    case 50004:
      return new MediaError("service", 503)
    default:
      return new MediaError("unknown", 502)
  }
}
