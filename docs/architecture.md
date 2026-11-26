# TypeForge architecture

This document describes the repository and deployment **as they are** at `master` @ `37f832b`
(2026-11-26). Older versions of this file described Cloudflare Workers, Hyperdrive, R2, Queues, KV
and three regional databases; none of that exists. The production brand is **TypingScholar**
(`www.typingscholar.com`); the codebase is named **TypeForge**.

## 1. The system in one picture

```text
        Browser (SvelteKit hydration, svelte-clerk)
                          │ HTTPS
                          ▼
┌───────────────────────────────────────────────────────────────────────┐
│ Vercel — one deployment, region fra1                                  │
│                                                                       │
│  apps/web — @typeforge/web (SvelteKit 2, adapter-vercel)              │
│   ├── pages                 SSR + client-side navigation              │
│   └── /api/*  ──fallback──► Hono app (apps/api)                       │
│                             logger → secureHeaders → CORS → JSON      │
│                             → rate limit → db → auth → routes         │
│                                        │                              │
│                                        ▼                              │
│                             Drizzle / postgres-js                     │
└────────────────────────────────────────┼──────────────────────────────┘
                                         │ TLS, pooled port 25061
                                         ▼
                        DigitalOcean managed PostgreSQL
                        one cluster, one database, one DATABASE_URL
                        (the cluster also serves an unrelated app — see
                         docs/database-cutover.md)

   external services: Clerk (auth) · Stripe (billing) · Resend/SMTP (email)
                      Sentry (optional; inert without a DSN)
```

There is no separate API deployment, no Cloudflare layer, no queue, no object storage and no
cache service.

## 2. Deployables and runtimes

| Fact | Value | Evidence |
| --- | --- | --- |
| Deployables | **one**: `@typeforge/web` | `svelte.config.js` uses `adapter-vercel`; only web has a `build` output |
| API | Hono app imported by the fallback route; no server of its own | `apps/web/src/routes/api/[...paths]/+server.ts` |
| Vercel project | `type-forge-api` | `.vercel/project.json` |
| Root Directory | `apps/web` | `.vercel/project.json` |
| Node runtime | `nodejs22.x` | adapter config and the route's `export const config` |
| Region | `fra1` | production `x-vercel-id` header |
| Node versions in repo | `.nvmrc` 20.18.2 · `engines >=20` · Vercel project 24.x · runtime nodejs22.x | four places, inconsistent |

**`vercel.json` is ambiguous.** The repo-root `vercel.json` declares `framework`, `buildCommand`,
`regions: ["fra1"]` and a `functions` block for `apps/web/src/routes/api/**/*.ts`. Vercel reads
`vercel.json` from the *Root Directory*, which is `apps/web`, so the root file is likely inert. This
was not confirmed against the Vercel project, and the deployment works either way; the runtime in
code is the reliable pin. Do not assume root `vercel.json` controls the build or region.

## 3. Request lifecycle

### Pages

SvelteKit server-renders pages. `apps/web/src/hooks.server.ts`:

1. `Sentry.sentryHandle()` (first, so tracing spans the request) — no-op without a DSN.
2. Clerk handler (`svelte-clerk` server): requires `PUBLIC_CLERK_PUBLISHABLE_KEY` and
   `CLERK_SECRET_KEY` for **every** request; throws if missing.
3. Auth guard: redirects unauthenticated users away from non-public app routes; detects UI locale
   from `Accept-Language` and injects `lang`/`dir` into the HTML shell.

`handleError` is `Sentry.handleErrorWithSentry()`, so page/`load`/server-route errors are reported
when Sentry is enabled.

### API

All `/api/*` requests hit the SvelteKit fallback, which calls `app.fetch(request, env)`. Hono's
middleware order (`apps/api/src/index.ts`):

| Order | Middleware | Notes |
| --- | --- | --- |
| 1 | `logger`, `secureHeaders`, `cors`, `prettyJSON` | CORS allows the TypingScholar/TypeForge origins and localhost |
| 2 | `GET /health`, `GET /api/health` | before DB/auth so health checks stay cheap |
| 3 | `rateLimits.api` on `/api/*` | 300 req/min, in-process `Map` |
| 4 | `dbMiddleware` | builds a Drizzle client from `DATABASE_URL` **per request** and stores it on the context |
| 5 | `authMiddleware` | verifies the Clerk bearer JWT, maps `clerkId` → internal `users.id` |
| 6 | route modules | `/api/v1/{sessions,lessons,progress,users,organisations,billing,admin,contact}` |

Route errors go through `handleApiError`, which calls the error-reporter seam. The web app binds
that seam to Sentry in `apps/web/src/lib/server/api-error-reporting.ts` (kept out of the route file
so it can be tested without SvelteKit virtual modules).

The route modules, their handlers and the hand-written RPC client (`apps/api/src/client.ts`, which
is `@ts-nocheck`) are the API contract. See
[`project-review-2026-11-26.md`](project-review-2026-11-26.md) for the gaps in that contract and in
the tests around it.

## 4. Database

| Fact | Value |
| --- | --- |
| Provider | one DigitalOcean managed PostgreSQL cluster (since the 2026-10-02 cutover) |
| Connection | a single `DATABASE_URL`, **pooled port 25061**, `sslmode=require` |
| Client | `drizzle-orm/postgres-js`; `prepare: false` because the pooler runs PgBouncer in transaction mode; small pool (`DB_POOL_MAX` override) |
| Schema | 45 tables in 8 domain files under `packages/db/src/schema/` (+ `index.ts`) |
| Migrations | `0000`–`0004`, five files in `packages/db/drizzle/`, journal at `0004` |
| Tests | committed migrations are replayed into PGlite (`packages/db/src/testing`) |

Domains (`packages/db/src/schema/`):

| File | Tables cover |
| --- | --- |
| `identity.ts` | users, profiles, preferences, devices |
| `organisations.ts` | organisations, memberships, invitations, classes, policies |
| `billing.ts` | plans, subscriptions, seats, invoices |
| `curriculum.ts` | languages, keyboard layouts, lessons, exercises |
| `sessions.ts` | typing sessions, keystrokes, per-session metrics |
| `gamification.ts` | achievements, streaks, XP, leaderboards |
| `notifications.ts` | notification templates/instances, audit logs |
| `compliance.ts` | privacy/consent data |

**The old region and replica logic is dead code.** `apps/api/src/middleware/regional-routing.ts`
(the name is historical) resolves the one `DATABASE_URL` and calls `createDb()` on every request
without ever closing the client — a known connection-churn issue under serverless fan-out.
`packages/db/src/client.ts` still exports `createReadReplicaDb`, but nothing calls it. Users have a
`home_region` column and Clerk tokens carry a region claim; **neither selects a database**. There is
no Hyperdrive, no read replica and no routing middleware beyond this one.

The old Hetzner host `157.180.84.79` is dead (root filesystem full; its cluster PANIC'd on
2026-10-02). Do not point anything at it. The cutover, TLS/pooler reasoning and reachability options
are in [`docs/database-cutover.md`](database-cutover.md).

## 5. Authentication and the browser API allowlist

- **Server verification** — `packages/auth/src/clerk.ts` verifies a bearer JWT with Clerk's
  `verifyToken`; `apps/api/src/middleware/auth.ts` is the only consumer of
  `getAuthState`/`extractBearerToken`. Users are keyed by an internal Postgres UUID; `users.clerkId`
  is a `text UNIQUE NOT NULL` provider column (the main Clerk lock-in in the data model).
- **Browser requests** — `createAuthenticatedFetch` attaches the Clerk token only to paths approved
  by the allowlist in `apps/web/src/lib/api/authenticated-api-target.ts`. Anything not matching
  returns a **synthetic 403 without dispatching a request**. Every new authenticated API path must
  be added there, or the UI silently does nothing; that happened to the organisation
  invitation/class/policy endpoints before the 2026-11-26 fix (`ea16cf3`), which allowlisted them.
- **Unused auth surface** — `packages/auth` also contains `coppa.ts` (parental consent read from
  Clerk `publicMetadata`), `sso.ts` (Google Workspace) and `permissions.ts`; nothing outside the
  package imports them. COPPA/SSO are not enforced anywhere in the request path.

## 6. Observability and rate limiting

**Sentry is wired, and inert without configuration:**

- `apps/web/src/hooks.server.ts` — module-scope `Sentry.init` (`enabled: Boolean(SENTRY_DSN)`),
  `sentryHandle()` first in the handle sequence, `handleErrorWithSentry()`. Data collection is
  explicitly denied (no user info, cookies, headers, bodies, query params, DB parameters or local
  variables) because this is K-12 learner data.
- `apps/web/src/hooks.client.ts` — browser init from `PUBLIC_SENTRY_DSN`, plus client
  `handleErrorWithSentry()`.
- `apps/web/src/lib/server/api-error-reporting.ts` — binds `@typeforge/api`'s vendor-free
  error-reporter seam to Sentry with `captureException`.

Without a DSN nothing is sent; local development and CI run with none.

**Rate limiting** is `apps/api/src/middleware/ratelimit.ts`: a module-level `Map` keyed on
`CF-Connecting-IP`/`X-Forwarded-For` + path. Only the `api` preset (300/min) is mounted on `/api/*`;
`strict`, `standard`, `relaxed` and `auth` presets exist but are unused. On serverless this is
per-instance and never evicted, so it throttles accidents, not attackers. Upstash is mentioned in
comments only and is not a dependency.

## 7. Testing and CI

| Layer | What runs |
| --- | --- |
| Unit | Vitest via Turbo; 474 tests / 31 files at `e51b3f1` (the review's uncached run). The four fix commits add two test files and more cases (33 files at `37f832b`). |
| Integration | `apps/api/src/routes/*.integration.test.ts` against PGlite with the real committed migrations (`packages/db/src/testing`): `billing`, `lesson-progress`, `sessions`, `organisation-invitations` |
| E2E | none |
| Untested | `@typeforge/auth`, `@typeforge/ui`, `@typeforge/assets`; auth middleware, Stripe webhooks, most organisation routes |

CI (`.github/workflows/ci.yml`) runs on push to `master`, on pull requests and on demand:
`typecheck` → `lint` → `test` → `build`, Ubuntu, Node from `.nvmrc`, pnpm 9.15.1. Run #109
(`e731fb7`) and run #110 (`37f832b`) both succeeded.

**Deployment is not gated by CI.** Pushing `master` triggers a Vercel build through the Git
integration; production build stamps landed 13–23 seconds after their pushes, before the matching
CI runs finished. The deploy path does not check that the commit is green.

## 8. What is deliberately not implemented

| Old claim | Reality |
| --- | --- |
| API on Cloudflare Workers; Pages/R2/Queues/KV | No `wrangler.toml`; Hono runs inside the Vercel SvelteKit function |
| Hyperdrive, three regions (EU/US/AF), residency routing | One `DATABASE_URL`, one cluster, one region; `homeRegion` never routes |
| Upstash Redis cache/limiter | In-process `Map` |
| Hetzner/Vultr regional Postgres | Dead since 2026-10-02; DigitalOcean managed cluster |
| Certificates with stable ids/verify URLs | Page renders live stats; no `certificates` table |
| COPPA/SSO enforcement | Helpers exist in `packages/auth`, imported by nothing |
| GDPR data residency | Not implemented; storage is single-region |

## 9. Documentation map

| Document | Contents |
| --- | --- |
| [`README.md`](../README.md) | Setup, commands, deployment, project structure |
| [`database-cutover.md`](database-cutover.md) | Managed-cluster setup, tunnel, reachability options |
| [`completion-audit.md`](completion-audit.md) | October audit; still-honest gap list |
| [`project-review-2026-11-26.md`](project-review-2026-11-26.md) | Current evidence-based review |
| [`session-handoff.md`](session-handoff.md) | Working state, open items, gotchas |
| [`seo-strategy.md`](seo-strategy.md) | Search/IndexNow notes |
