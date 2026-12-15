export const publicFailures = [
  "invalid_url",
  "invalid_format",
  "unavailable",
  "restricted",
  "service",
  "busy",
  "paused",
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

// File errors and per-request throttles must not pause other visitors.
export function isAccountError(code: number) {
  return [40020, 40070, 40071, 40110, 50004].includes(code)
}

export function lumoxError(code: number, retryMs: number) {
  if (isAccountError(code)) return new MediaError("service", 503)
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
    default:
      return new MediaError("unknown", 502)
  }
}
