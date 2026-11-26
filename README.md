# TypeForge

**Multilingual adaptive typing platform.** Live at [www.typingscholar.com](https://www.typingscholar.com).

> **Two names, one product.** The production brand is **TypingScholar** (`typingscholar.com`); the
> repository, npm scope (`@typeforge/*`), code identifiers and design docs still say **TypeForge**.
> This document uses *TypeForge* for the codebase and *TypingScholar* for the deployed product.
> Renaming is a separate, mechanical change and has not happened.

## What it is

A SvelteKit web app with a Hono API mounted inside it, backed by one PostgreSQL database and
deployed as a single Vercel project. The core loop is live: choose a lesson or practice text, type
it, score each keystroke, submit the session, and progress is recorded.

What is actually implemented:

- **31 languages, 11 keyboard layouts, 298 lessons** defined in code (`@typeforge/curriculum` for
  lessons, `@typeforge/layouts` for layouts, `packages/db/src/seed/languages.ts` for languages) and
  seeded into the database. Production `/api/v1/lessons` returns all 298.
- **A real typing kernel** — `apps/web/src/lib/typing/typing-session.ts` splits prompts into NFC
  grapheme units, resolves each unit's physical key from the layout the learner is shown, and is
  composition/IME aware. All three scoring surfaces (learn, practice, placement test) use it.
- **Accounts and money paths** — Clerk authentication, Stripe subscriptions and organisation seat
  billing, Resend/SMTP transactional email.
- **Organisation features** — invitations, classes, policies, roster and seat management exist in
  the API and UI; they are newer and less tested than the core loop. The browser client only sends
  authenticated requests to an allowlisted set of API paths (see
  [`docs/architecture.md`](docs/architecture.md)); earlier organisation surfaces were dead because
  of that allowlist, and the 2026-11-26 fixes brought them into it.
- **Optional Sentry** wiring for both browser and server, inert until a DSN is configured.

The 2026-11-26 review documents the state at `e51b3f1` with `file:line` evidence:
[`docs/project-review-2026-11-26.md`](docs/project-review-2026-11-26.md). Its P0 items — the
session IDOR, invitation email binding and the browser allowlist — were fixed in the four commits
immediately after it; its P1/P2 findings (billing seat lifecycle, the untyped API client, deploy
gating, …) are still open.

## Tech stack

| Layer | What is actually used |
| --- | --- |
| Web app | SvelteKit 2.57 / Svelte 5, TypeScript, Tailwind 3 |
| API | Hono 4 in `apps/api`, **mounted as a SvelteKit fallback route** — it ships inside the web deployable and has no server of its own |
| Database | One DigitalOcean managed PostgreSQL cluster; Drizzle ORM 0.45 over `postgres-js` |
| Auth | Clerk via `svelte-clerk` |
| Billing | Stripe (`stripe` 14) |
| Email | Resend HTTP API first, SMTP (nodemailer) fallback |
| Monitoring | `@sentry/sveltekit`, enabled only when a DSN is set |
| Rate limiting | In-process `Map` in `apps/api/src/middleware/ratelimit.ts` — per serverless instance |
| Deployment | Vercel, region `fra1`, **one deployable** |
| CI | GitHub Actions (`typecheck` → `lint` → `test` → `build`) |
| Monorepo | pnpm 9.15.1 workspaces + Turbo 2 |

**Cloudflare is not part of this stack.** There is no `wrangler.toml` anywhere in the repository;
there are no Workers, Pages, R2, Queues, KV or Hyperdrive bindings. Any such claim in an older
document is obsolete — see [`docs/architecture.md`](docs/architecture.md).

## Getting started

Prerequisites: Node **20.18.2** (`.nvmrc`; `engines` says `>=20`) and pnpm **9.15.1**
(`packageManager`).

```bash
pnpm install

# Web-app variables (Clerk keys, Sentry, SEO). Vite loads this file from apps/web.
cp apps/web/.env.example apps/web/.env

# The server-side contract is .env.example at the repo root. Copy it if you like, but nothing
# loads it automatically — export those variables into the process environment instead
# (Vercel supplies them in production).
```

Two variables are **required at request time**, validated in `apps/web/src/hooks.server.ts`:

- `PUBLIC_CLERK_PUBLISHABLE_KEY`
- `CLERK_SECRET_KEY`

Without them every request throws, so the app cannot serve a page — that is also why there is no
end-to-end test suite (see below). `DATABASE_URL` is required for anything the API touches; the
remaining keys in `.env.example` are optional (Stripe, Resend/SMTP, Sentry).

### Development

```bash
pnpm dev        # web app + the mounted API on http://localhost:5173
```

There is **no separate API dev server**. `@typeforge/api` has no `dev` script, and `/api/*` is
handled by the web app's fallback route. The root `dev:api` script exists but points at a Turbo task
that no package defines; it does not work.

### Database

Use the **pooled** port (`25061`) and `sslmode=require`:

```bash
export DATABASE_URL="postgresql://<user>:<password>@<host>:25061/typeforge?sslmode=require"
pnpm db:migrate
pnpm db:seed
```

`pnpm db:seed` is **required after migrating**, not optional. The lesson catalogue lives in code,
but `POST /sessions` resolves a lesson slug against the `lessons` table; with an empty table the
session cannot link a lesson and `user_progress` is never written, so completion is silently not
recorded. Seeding is idempotent (upserts), which is also how catalogue changes are pushed. The
managed-cluster setup, cutover history and verification queries are in
[`docs/database-cutover.md`](docs/database-cutover.md).

## Commands

Verified against the `package.json` files in the repo:

| Command | Does |
| --- | --- |
| `pnpm dev` / `pnpm dev:web` | Start the Vite dev server (API included) |
| `pnpm build` | Turbo build; only `apps/web` produces a deployment artifact |
| `pnpm typecheck` | `svelte-check` for web, `tsc --noEmit` for the rest |
| `pnpm lint` | ESLint |
| `pnpm test` | Vitest across the workspace (`turbo run test`) |
| `pnpm test:unit` | `turbo run test:unit` (same suites, different task name) |
| `pnpm format` / `pnpm format:check` | Prettier (not enforced in CI) |
| `pnpm db:generate` | Drizzle migration from the schema |
| `pnpm db:migrate` / `db:push` / `db:studio` | Drizzle-kit against `DATABASE_URL` |
| `pnpm db:seed` | Seed languages, layouts and lessons |
| `pnpm sounds:generate` / `sounds:check` | Regenerate/verify `packages/assets` audio |
| `pnpm seo:indexnow` | Submit URLs to IndexNow |
| `pnpm clean` | Turbo clean |

Not advertised, because they do not exist: `test:e2e` and `deploy:api`.

## Testing

| Layer | Reality |
| --- | --- |
| Unit | `pnpm test`; **474 tests across 31 files** when the 2026-11-26 review ran them uncached at `e51b3f1`. HEAD adds more (33 test files at `37f832b`). Parameterised cases mean a naive `it(` count reads lower. |
| Integration | `apps/api/src/routes/*.integration.test.ts` run the **real committed migrations** against in-process PGlite via `packages/db/src/testing`. Constraint, enum and `ON CONFLICT` behaviour is genuine, with no database service. |
| End-to-end | **None**, deliberately — see below. |
| No tests at all | `@typeforge/auth`, `@typeforge/ui`, `@typeforge/assets` (they run `--passWithNoTests`). |

CI runs `typecheck`, `lint`, `test` **and `build`** on every push to `master` and every PR
(`.github/workflows/ci.yml`). Run it before trusting a change:
`pnpm exec turbo run typecheck lint test build --force`. Turbo's cache otherwise hides regressions.

## Deployment

There is exactly **one deployable**. The Hono API is mounted as a SvelteKit fallback in
[`apps/web/src/routes/api/[...paths]/+server.ts`](apps/web/src/routes/api/%5B...paths%5D/+server.ts),
so it is bundled into the `@typeforge/web` Vercel deployment rather than deployed separately.

| Fact | Value |
| --- | --- |
| Vercel project | `type-forge-api` (`.vercel/project.json`) — the name is historical; the project builds the web app |
| Root Directory | `apps/web` |
| Runtime | `nodejs22.x` (adapter-vercel config **and** the API route's `config`) |
| Region | `fra1` — confirmed by production `x-vercel-id` |
| Production URL | https://www.typingscholar.com (brand: TypingScholar) |
| Trigger | Push to `master` through Vercel's Git integration |

Deploy is **push-triggered and independent of CI**: the `e731fb7` production build landed 23 seconds
after its push, and `37f832b` landed 13 seconds after its push (2026-11-26T19:54:55Z), while the
matching CI runs finished afterwards. Nothing prevents a red commit from deploying.

**Manual deploys are guarded.** For a deliberate redeploy of a pushed commit, use `pnpm deploy:prod`.
It runs [`scripts/ensure-clean-pushed.mjs`](scripts/ensure-clean-pushed.mjs) first, which refuses to
continue when the working tree is dirty, the branch is not `master`, or `HEAD` differs from
`origin/master`. Do not run `vercel deploy` directly: it uploads whatever is on disk, and an
unpushed local build is how production once came to run a commit CI had never seen.

**`vercel.json` ambiguity.** A `vercel.json` exists at the repo root (`buildCommand`, `regions`,
`functions`). Vercel reads `vercel.json` from the **Root Directory**, which is `apps/web`, so the
root file's settings are probably inert — but this could not be confirmed against the project, and
the deploy succeeds either way. Treat the runtime pin in code (`svelte.config.js` and the route's
`config`) as the source of truth, and do not assume the root file's `buildCommand`/`regions` apply.

Node versions are inconsistent in four places: `.nvmrc` = 20.18.2, `engines` = `>=20`, the Vercel
project setting = `24.x`, adapter/runtime = `nodejs22.x`. The runtime value is the one that matters
for deploys.

## Not set up, deliberately

These are gaps by decision or by honest omission, not unfinished pages:

- **No e2e suite.** Booting the app needs Clerk keys, a seeded database and Playwright browsers in
  CI. The app refuses to serve *any* request without Clerk keys, so a suite that cannot boot was
  worse than none; adding one is a small project described in
  [`docs/completion-audit.md`](docs/completion-audit.md).
- **No Cloudflare, no Hyperdrive.** No Workers/Pages/R2/Queues/KV, no `wrangler.toml`. The API runs
  in the Vercel Node runtime, not the edge.
- **No regional routing or multi-region data residency.** One managed cluster, one `DATABASE_URL`,
  one region. The old "EU/US/Africa residency" claim is retired; `homeRegion` is stored on users
  but never selects a database, and `createReadReplicaDb` has no callers.
- **No durable rate limiting or cache.** The limiter is a process-local `Map`, so limits reset on
  every cold start and are per instance. Upstash is mentioned in a comment, not a dependency.
- **No read replicas, no queues, no certificates table.** The certificate page renders live stats;
  there is no stable certificate id or verify URL.
- **No `CONTRIBUTING.md`.** This is a proprietary repository; there is no contribution process
  documented or enforced beyond the CI gates and the design spec.

## Project structure

```text
typeforge/
├── apps/
│   ├── web/                 # SvelteKit app — the only deployable
│   └── api/                 # Hono app, mounted by web; no independent build or dev target
├── packages/
│   ├── db/                  # Drizzle schema (45 tables), 5 migrations, seed, PGlite test harness
│   ├── auth/                # Clerk wrapper; COPPA/SSO/permissions helpers are not wired up
│   ├── curriculum/          # 298 lessons + adaptive scheduler
│   ├── layouts/             # 11 keyboard layout maps
│   ├── metrics/             # WPM/accuracy/consistency primitives (some still unused)
│   ├── ui/                  # shared Svelte 5 components
│   └── assets/              # generated audio; no runtime consumer yet
├── infra/                   # LEGACY Hetzner/Vultr setup scripts, bindings and backups — not used
├── design/                  # "Kinetic Foundry" design specification
├── docs/                    # architecture, cutover, audit, review, handoff, SEO
├── scripts/                 # sound + IndexNow generation
└── .github/workflows/ci.yml
```

Stale names survive in code for historical reasons: `apps/api/src/middleware/regional-routing.ts`
connects to the one database, `apps/web/src/app.d.ts` still declares Hyperdrive/Queue/R2/KV types,
and `packages/db/src/client.ts` still exports `createReadReplicaDb`. Nothing reads those bindings.

## Design system

The UI follows the **Kinetic Foundry** specification in [`design/DESIGN.md`](design/DESIGN.md):
amber `#ffc56c` for action, teal `#41e4c0` for accuracy, Newsreader/Manrope/Space Grotesk
typography, sharp 0-radius geometry with notched corners, and separation by tonal surface shifts
instead of borders.

## Documentation

| Document | Contents |
| --- | --- |
| [`docs/architecture.md`](docs/architecture.md) | How the deployed system is actually wired |
| [`docs/database-cutover.md`](docs/database-cutover.md) | Managed-cluster setup and the 2026-10-02 hetzner crash |
| [`docs/completion-audit.md`](docs/completion-audit.md) | October completion audit; still honest about gaps |
| [`docs/project-review-2026-11-26.md`](docs/project-review-2026-11-26.md) | Evidence-based review of the current tree |
| [`docs/session-handoff.md`](docs/session-handoff.md) | Working state, open items, gotchas |
| [`docs/seo-strategy.md`](docs/seo-strategy.md) | Search/IndexNow notes |

## License

Proprietary — all rights reserved.
