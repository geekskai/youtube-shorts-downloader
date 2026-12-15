# YoutubeShortDownloader — Free YouTube Shorts Downloader

<div align="center">

[![Site preview](/public/static/images/geekskai-blog.png)](https://youtubeshortdownloader.com/)

[![GitHub stars](https://img.shields.io/github/stars/geekskai/youtubeshortdownloader?style=social&label=Stars)](https://github.com/geekskai/youtubeshortdownloader)
[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/git/external?repository-url=https://github.com/geekskai/youtubeshortdownloader)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-blue.svg)](https://www.typescriptlang.org/)
[![Tailwind CSS](https://img.shields.io/badge/Tailwind_CSS-Ready-06B6D4.svg)](https://tailwindcss.com/)

[Live site](https://youtubeshortdownloader.com/) · [中文说明](https://github.com/geekskai/youtubeshortdownloader/blob/main/README-CN.md)

**Built from the [GeeksKai blog](https://github.com/geekskai/blog) stack — refocused on YouTube Shorts downloading and SEO-friendly docs.**

</div>

---

## About this project

**YoutubeShortDownloader** ([youtubeshortdownloader.com](https://youtubeshortdownloader.com/)) is a **Next.js** web app that ships a **free YouTube Shorts downloader**—paste a link, save MP4—plus **MDX** articles and guides. The codebase was **migrated and adapted** from the open-source blog template **[geekskai/blog](https://github.com/geekskai/blog)** (same App Router, Contentlayer2, Tailwind, and content pipeline), then **rebranded and trimmed** for this product.

If the original blog template helped you, consider starring **[geekskai/blog](https://github.com/geekskai/blog)** as well as this repo.

## Features

- **Downloader** — Paste a YouTube Shorts link and save the video as MP4, with UX tuned for quick mobile and desktop use.
- **Content** — Blog-style **MDX** posts under `data/blog` (math via KaTeX, SEO metadata, optional FAQ front matter).
- **i18n** — [next-intl](https://next-intl-docs.vercel.app/)–based locale routing under `app/[locale]`.
- **Performance & SEO** — Next.js 14 App Router, static generation where configured, sitemap/IndexNow scripts as in repo.

## Tech stack

| Area | Stack |
|------|--------|
| Framework | **Next.js 14** (App Router), **React 18**, **TypeScript** |
| Content | **contentlayer2** + **MDX** |
| Styling | **Tailwind CSS 3** |
| i18n | **next-intl** |
| Analytics / extras | **Pliny** (optional integrations) |

## Quick start

```bash
git clone https://github.com/geekskai/youtubeshortdownloader.git
cd youtubeshortdownloader
yarn
yarn dev
```

**Windows (PowerShell)** — if your environment needs it:

```powershell
$env:PWD = (Get-Location).Path
yarn dev
```

Open [http://localhost:3000](http://localhost:3000) (exact port may vary).

### Downloader configuration

The [V3.0 plan](./ITERATION_PLAN_V3.0.md) combines the six-entry download requirements, implementation status and remaining release checks.

Use Node.js 22.9+ with native WebSocket support. All six tools share one Neon PostgreSQL ledger. Keep these variables server-side and use separate development, preview and production databases.

| Variable | Purpose |
| --- | --- |
| `DATABASE_URL` | Pooled Neon connection string for the Next.js server, including TLS options. |
| `DATABASE_URL_UNPOOLED` | Direct connection to the **same** Neon branch, required only for migrations. |
| `MEDIA_COOKIE_SECRET` | Random signing secret of at least 32 characters shared across instances. Rotation resets anonymous identities. |
| `LUMOX_API_KEY` | Server token for the [Lumox downloader API](https://www.lumoxtools.com/api-docs). Never needed by tests. |
| `LUMOX_DAILY_CREDITS` | Positive integer UTC-day budget. Missing, invalid or insufficient budget blocks new tasks. |
| `LUMOX_MAX_CREATE_COST` | Worst-case cost per creation, defaults to 10. Do not lower it based on a temporary VIP discount. |
| `MEDIA_ALERT_WEBHOOK_URL` | Optional server-only HTTPS receiver for pause and daily audit alerts. Structured logs remain available without it. |
| `LUMOX_LOW_BALANCE` | Optional low-balance warning threshold, defaults to 100. |
| `DOWNLOAD_CREATION_ENABLED` | Set to `false` to block new creations while keeping reads, recovery and settlement available. |
| `CRON_SECRET` | Random secret for scheduled cleanup and reconciliation. Both routes reject missing or incorrect bearer tokens. |

### Database setup and cutover

1. Set the server variables locally in `.env.local` or inject them into the appropriate deployment environment. Keep creation disabled during migration. Keep the migration role out of the serving environment.
2. Review the versioned SQL in [drizzle](./drizzle). Run `yarn db:migrate` using the direct connection on an isolated branch first. For future schema changes, edit [schema.ts](./lib/db/schema.ts), run `yarn db:generate` and review the diff. Builds never migrate a database.
3. For a first deployment use an empty application database. If a previous ledger already contains live traffic, freeze new creations, snapshot and reconcile outstanding tasks, aliases, current UTC usage and provider reservations before enabling writes. The initial migration creates tables only. Never run two independent writable ledgers or switch back to stale balances.
4. Verify the quota route and both cron routes, the daily budget and the connection target before enabling creation. On failure disable new creation and retain the database for reconciliation.

Each signed browser gets three free files per UTC day across all formats. Registration and its five-file allowance are a later phase. A pending task holds one slot until readiness, confirmed failure or link expiry. A task can transition to ready only once. A fresh request ID for the same active selection is an alias. Replays of expired IDs cannot create files. Clearing cookies changes the anonymous identity.

### Recovery and cost review

- Apply migrations in order through [0003](./drizzle/0003_free_download_monitor.sql) before deploying. Account-wide errors or a zero balance pause new downloads for at least five minutes. Existing tasks remain accessible.
- Daily cleanup reports the previous UTC day. Run `yarn db:review --summary YYYY-MM-DD` for a read-only report without notifications. Check repeated charges against receipts before adjusting costs. Quota comparisons are available only for today and yesterday.

- A create transaction reserves both budgets. An independent conditional update grants one send right. Never retry a billable POST after a timeout. A missing database blocks dispatch. If the response is lost, check the original ID and its receipt.
- [Vercel schedules](./vercel.json) invoke `GET /api/cron/download-reconcile` every 5 minutes and `GET /api/cron/cleanup` daily at 02:15 UTC with `Authorization: Bearer <CRON_SECRET>`. Verify [schedule limits](https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing) before rollout. A daily-only plan needs an external 5-minute scheduler and removal of that entry from Vercel cron configuration.
- Apply [migration 0002](./drizzle/0002_delivery_recovery.sql) before deploying the new readers. It preserves delivery failures and deferred fees independently of temporary tasks. Reconciliation scans at most 50 operations per run, reserving 10 slots and up to 8 seconds for live deliveries when costs fill the queue. It releases only provably unsent reservations, settles known charges and looks up missing costs by exact provider record and selection. Unknown dispatches with no trusted record require manual investigation. While a file is pending, the scheduler also checks for delivery failures after the charge has settled. A failed file releases the user hold without implying a provider refund.
- Cleanup removes expired parses, short-lived tasks, old usage and rate events. Validity is enforced on reads. Small request ID mappings and provider accounting records survive cleanup to prevent replays and preserve audit evidence. Define their long-term retention before deleting historical identities.
- Run `yarn db:review` from a trusted terminal to inspect up to 100 flagged or pending operations. This command is read-only by default. Do not infer ownership from timestamps or video IDs. Use `yarn db:review --after <owner>:<taskId>` with the printed cursor for the next page or `yarn db:review --task <taskId>` to inspect a specific operation.
- For a `reconciliation_required` operation with no initial settlement, verify the dispatch and fee against independent provider evidence. Run `yarn db:review --resolve < evidence.json` with the fields below plus the original `videoId`, `resourceType` and `formatId`. Only a confirmed uncharged refusal without a provider record permits `recordId: null` with `finalCost: 0`. An unknown outcome stays on hold. Never submit another download to recover a receipt.
- Only after independently verifying a final provider amount, `yarn db:review --apply < evidence.json` accepts one JSON object with `owner` and `taskId` UUIDs, the original numeric-string `recordId`, stable `evidenceId`, increasing integer `revision`, nonnegative integer `finalCost` and a short `reason`. Use the final amount, not the delta. This appends one correction to the original UTC budget. Duplicate evidence is ignored and contradictory revisions are flagged. Never put secrets, signed links or media in evidence.

### Automated verification

Run `yarn test:media:unit` for browser and domain tests only. The full `yarn test:media` command and CI require PostgreSQL. Use a disposable Unix-socket instance with local trust or peer authentication and a role permitted to create databases. For example, adapt the socket path and local role as needed.

```bash
MEDIA_TEST_PG_SOCKET=/tmp/.s.PGSQL.5432 PGUSER=postgres yarn test:media
```

The integration suite creates and drops its own randomly named database. It overrides the application URL and the provider token, intercepts provider requests and routes the Neon wire protocol to the local socket. The full command fails if the socket is missing or inaccessible.

## Project layout (high level)

- `app/[locale]/` — Pages, layouts, and tool routes.
- `data/blog/` — MDX posts and front matter.
- `contentlayer.config.ts` — Content models and MDX pipeline.
- `messages/` — Locale strings for `next-intl`.
- `scripts/` — Build helpers (e.g. post-build, IndexNow).

## Deployment

### Vercel

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/git/external?repository-url=https://github.com/geekskai/youtubeshortdownloader)

Set environment variables in the Vercel project dashboard as needed (analytics, Giscus, API keys for optional features). Copy from `.env.example` if present in the repo, or add only what you enable.

### Static / other hosts

Some setups use:

```bash
EXPORT=1 UNOPTIMIZED=1 yarn build
```

Confirm with your hosting docs and `next.config.js` for this project.

## Contributing

Issues and PRs are welcome: bug fixes, docs, accessibility, and new tools that fit the YoutubeShortDownloader scope.

## License

[MIT](https://github.com/geekskai/youtubeshortdownloader/blob/main/LICENSE) © [geeks kai](https://youtubeshortdownloader.com)

### Upstream & attribution

- **Blog foundation**: [geekskai/blog](https://github.com/geekskai/blog) — original Next.js + Contentlayer blog template this project grew from.
- **Third-party components**: Some tools may bundle or adapt other MIT-licensed projects; see per-tool `ATTRIBUTION.md` or license files where applicable.

---

<div align="center">

Made with care for [YoutubeShortDownloader](https://youtubeshortdownloader.com/)

</div>
