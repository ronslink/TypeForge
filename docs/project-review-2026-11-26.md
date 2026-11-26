# TypeForge — repo & project review, 2026-11-26

Independent review of `master` at `e51b3f1`. Gates were executed; production was probed live;
source claims carry a `file:line`. Anything I could not verify is labelled as such.

## Update — same day, after the review

The findings below were acted on immediately. This section records what changed so the document is
not read as current state; the analysis underneath is left as written, at `e51b3f1`.

| Commit | Change |
| --- | --- |
| `80a052b` | `TypingInput` effect uses `void` for its dependency reads — the 2 lint errors that made HEAD red |
| `671d39c` | CI runs the production build; the workflow now gates four tasks, not three |
| `e731fb7` | This review, committed |
| `a44d05b` | `PUT /sessions/:id` scopes the update to the caller — the §4.1 IDOR |
| `4321e7e` | Invitation acceptance bound to the invited, verified mailbox; class must belong to the inviting org — §4.4 |
| `ea16cf3` | Browser allowlist admits the org classes/invitations/settings and invitation-accept paths — §4.3 |
| `37f832b` | Settings page calls the real `/api/v1/users/me*` paths (found while fixing §4.3) |

Verification: CI runs #109 (`e731fb7`) and #110 (`37f832b`) both success, all four gates incl.
build; production `/_app/version.json` is stamped after the `37f832b` push, so the fixes are live.
Production builds are **not** gated by CI — Vercel's Git integration deploys on push, which is why
fixing a red tree mattered more than usual here.

Two corrections to this document:

1. **§2's "structural gate gap" is now closed.** It described CI as typecheck/lint/test only. That
   was true at `e51b3f1`; `671d39c` added the build gate.
2. **§13's attribution was too broad.** The Cloudflare Workers / Hyperdrive / R2 / Queues / KV
   claims live in `docs/architecture.md`. `README.md`'s stack table actually said "Hono 4.x on
   Vercel"; its stale claims were different — PostgreSQL 17 "Regional", Hetzner/Vultr regional
   deployment, Upstash Redis, S3-compatible storage, and the missing `.dev.vars.example` setup step.
   Both files have since been rewritten.

Still open: the P1 findings in §4 (billing seat revocation on cancel/failure, the `@ts-nocheck` API
client, per-request pool creation, durable rate limiting, Stripe webhook tests), and the product
decisions.

## Bottom line

The product is **real**: it is deployed, serving real data, and the core loop is tested. The
project's problem is not incompleteness — it is that **the repository stopped describing itself
accurately**, and the newest work escaped every gate.

Four things matter more than the rest:

1. **The tree that is deployed has never passed CI, and cannot.** Local `master` is 3 commits ahead
   of `origin/master`. Those 3 commits have never run in GitHub Actions, and the newest one
   **fails `lint`**. Production was built from that tree, not from the last green commit.
2. **A live IDOR.** `PUT /api/v1/sessions/:id` updates any session by id with no ownership check.
3. **The headline feature of the newest commit is dead in the browser.** Every new
   invitation / classroom / policy endpoint is refused by the client's own URL allowlist before it
   leaves the browser, so the org dashboard's new surfaces silently do nothing.
4. **The docs describe a system that was replaced a month ago.** README and `docs/architecture.md`
   still promise Cloudflare Workers, Hyperdrive, R2, Queues and three-region data residency.

## 1. Repo snapshot

| Fact | Value |
| --- | --- |
| Branch / HEAD | `master` @ `e51b3f1` — "fix: improve practice layout and add natural sentences" |
| Working tree | clean |
| vs. remote | **ahead 3, behind 0** (`origin/master` = `b715906`) |
| Commits | 186 |
| Unmerged remote branches | 4 stale: `codex/institution-checkout-dashboard` (May), `fix/landing-page-i18n`, `fix/middleware-auth-routes`, `fix/type-errors-api-client` (Apr) |
| Production source LOC | ≈45,600 across 212 files (test LOC ≈3,000, 6.3%) |
| Packages | 2 apps (`web`, `api`), 7 packages (`db`, `auth`, `curriculum`, `layouts`, `metrics`, `ui`, `assets`) |
| DB | 45 tables, 8 schema files, 5 migrations (`0000`–`0004`), schema ↔ migrations consistent |
| i18n | 16 catalogs × 622 keys, with a real parity test |
| CI | `.github/workflows/ci.yml`: typecheck → lint → test, on push to `master` and PRs |

The three unpushed commits are substantial: 31 files, **+2,714 / −288** — transactional email,
org invitations and classrooms, Stripe checkout gating, four new wordlists (id, vi, th, uk),
practice sentences.

## 2. Gate status

Run uncached with `--force` (turbo cache would otherwise hide regressions):

| Gate | Result | Detail |
| --- | --- | --- |
| `typecheck` | **PASS** | 9/9 tasks, ~24 s |
| `lint` | **FAIL** | `@typeforge/ui#lint`, 2 errors + 126 warnings, ~18 s |
| `test` | **PASS** | 8/8 tasks — 31 files, **474 tests**, ~15 s |
| `build` | **PASS** | 1/1 task (`@typeforge/web`), ~57 s, fresh `.vercel/output` |

The lint failure is 2 lines introduced by HEAD itself:

- `packages/ui/src/components/TypingInput.svelte:96-97` — bare `currentIndex;` / `units;`
  statements inside an `$effect`. They are there deliberately: Svelte 5 needs the reads to register
  dependencies. They trip `@typescript-eslint/no-unused-expressions`. `void currentIndex;` fixes it.

The 126 warnings are almost entirely **false positives**: `prefer-const` (115) fires on
`let { … } = $props()`, which cannot be `const`. The rule should be off for `.svelte` files; until
then the warning count is noise that hides the real ones (5 `no-explicit-any`, 2 `svelte/no-at-html-tags`).

**Structural gate gap:** CI runs typecheck, lint and test — but not `build`. A broken production
build can therefore only ever surface on Vercel, after merge.

## 3. Production reality

`https://www.typingscholar.com` is live on Vercel (`fra1`), and it is genuinely connected:

| Probe | Result |
| --- | --- |
| `GET /` | 200, full marketing page, 16-language picker |
| `GET /api/health` | 200 `{"status":"healthy",…}` |
| `GET /api/v1/lessons` | **200 with 135 KB of real rows** — UUIDs, slugs, `en`, `qwerty-us` → the database is reachable and seeded |
| `GET /api/v1/progress`, `/lessons/next`, `/users/me` | 401 `UNAUTHORIZED` — auth gate works |
| `GET /sitemap.xml`, `/robots.txt` | 200 |
| `GET /invite/abc123` | 200 rendering "Accept Invitation … Loading invitation…" |

Two conclusions from that last row and the build stamp:

- `/invite/[token]` **only exists in the unpushed commit `45a54e3`**. Production is therefore running
  code that is not in `origin/master` and that CI has never seen.
- Production's `/_app/version.json` is `1792535230598` → **2026-10-20T22:27:10Z**, 51 seconds after
  `e51b3f1` was committed (22:26:19Z). Production is serving the lint-red HEAD.

So the deployment path is: build locally → push to Vercel from the working tree. Vercel's Git
integration is documented, but nothing in the repo enforces that a deploy comes from a green,
pushed commit. This is the same failure mode `docs/completion-audit.md` recorded in October, one
cycle later.

Also live-relevant: the old Hetzner Postgres crashed on 2026-10-02 (root filesystem full); the last
recoverable dump was 9 users / 67 sessions / 7,363 keystrokes. The cutover to a DigitalOcean managed
cluster is documented in [database-cutover.md](database-cutover.md) and evidently worked, since
lessons are serving. The reachability decision that document leaves open has been resolved in
practice but not written down.

## 4. Findings

### P0 — fix before anything else

**1. IDOR on `PUT /api/v1/sessions/:id`** — [sessions.ts:778](apps/api/src/routes/sessions.ts#L778).
The handler calls `getAuth(c)` and discards the result; the update at
[:813-828](apps/api/src/routes/sessions.ts#L813-L828) filters on `typingSessions.id` only. The
neighbouring `GET /:id` does check ownership ([:767](apps/api/src/routes/sessions.ts#L767)) and
`POST /:id/keystrokes` does too — `PUT` was missed. Any authenticated user can overwrite another
learner's WPM, accuracy, counts and status. No test covers `PUT`.

**2. Unpushed, red, and deployed.** See §3. `pnpm exec turbo run lint --force` is red at HEAD, CI
would go red on push, and production already runs the tree. Fix: repair the 2 lines, push, verify
run #109, then redeploy from the pushed commit.

**3. Invitation acceptance cannot work** —
[authenticated-api-target.ts:6-39](apps/web/src/lib/api/authenticated-api-target.ts#L6-L39).
The browser attaches a bearer token only to an exact allowlist. The invite page accepts via
`/api/v1/organisations/invitations/:token/accept`
([invite/[token]/+page.svelte:81-82](apps/web/src/routes/invite/%5Btoken%5D/+page.svelte#L81-L82)),
which matches neither the fixed set nor the org UUID regex. `createAuthenticatedFetch` therefore
returns a **synthetic 403 without dispatching**
([authenticated-fetch.ts:66-75](apps/web/src/lib/api/authenticated-fetch.ts#L66-L75)). Same for the
org dashboard's new calls — `…/:id/classes`, `…/:id/invitations`, `…/:id/settings`
([org/+page.svelte:82-83,146,158,177,190](apps/web/src/routes/(app)/org/+page.svelte#L82-L83)):
class CRUD, policy saves and invite cancellation are silent no-ops when signed in. The billing
integration tests call the API directly, so nothing catches this.

**4. An invitation is not bound to the invitee** — [organisations.ts:196-230](apps/api/src/routes/organisations.ts#L196-L230).
`accept` never compares the accepting account's email with `invite.email`, then inserts an
`org_members` row with `invite.role`, rewrites `users.role` to `org_admin` / `teacher` / `learner`,
and allocates a seat. A forwarded admin invite is an org takeover. The token is a
`gen_random_uuid` (not guessable) and expiry/replay are handled correctly — the hole is ownership.

### P1 — correctness and money

**5. Paid seats survive cancellation and non-payment.** `upsertSubscriptionFromStripe` writes
`orgBilling.purchasedSeats` for *any* status including `incomplete` / `past_due`
([billing.ts:147-160](apps/api/src/routes/billing.ts#L147-L160)); `handleSubscriptionDeletion`
([billing.ts:428-445](apps/api/src/routes/billing.ts#L428-L445)) and
`handleInvoicePaymentFailed` change only `subscriptions.status`, never `purchasedSeats` or existing
`subscription_seats`. Seat allocation never consults subscription status, so an org keeps allocating
seats after it stops paying. The newest commit's "checkout required" gate only covers *increasing*
`purchasedSeats`.

**6. The API contract is unchecked.** [client.ts:1-2](apps/api/src/client.ts#L1-L2) is
`/* eslint-disable */` + `// @ts-nocheck`. That 1,215-line hand-written Hono RPC client is what 12
pages import, so any drift between it and the real routes is invisible to `tsc`, `svelte-check` and
ESLint. The client allowlist bug above is exactly the class of defect this file cannot catch.

**7. A new Postgres pool per request.** [regional-routing.ts:41](apps/api/src/middleware/regional-routing.ts#L41)
calls `createDb(dbUrl)` on every `/api/*` request and never closes it. Under serverless fan-out this
churns connections against a pooled endpoint. Relatedly, the "regional routing" the file and
`docs/architecture.md` describe is not implemented: there is one `DATABASE_URL`, and
`createReadReplicaDb` has no callers.

**8. Rate limiting is decorative** — [ratelimit.ts](apps/api/src/middleware/ratelimit.ts) is a
module-level `Map`, per-isolate on Vercel, never evicted, keyed off `X-Forwarded-For`. Only the
`api` preset is mounted. Upstash is still only a comment.

**9. Stripe webhooks are untested**, and implemented over `db: any` casts — the money path
(`POST /billing/webhook`, signature verification included) has no regression net.

**10. `POST /contact` sends email from an unauthenticated endpoint** with a honeypot and the shared
in-memory limiter as its only defences
([contact.ts:11](apps/api/src/routes/contact.ts#L11)); when env is missing it falls back to a
personal Gmail address. Combined with free-org creation + invite emails
([email.ts](apps/api/src/email.ts)), a throwaway account can send branded mail to arbitrary
addresses.

**11. Half-built surfaces are still shipped as if finished.**

| Surface | State |
| --- | --- |
| `certificate` page + OG image | rendered from live stats; **no `certificates` table**, so no stable id, no verify URL, no revocation |
| Org invitations/classes/policies | new UI, unreachable (§4.3); no tests for the 528-line change |
| Gamification / notifications | 13 of 45 tables have no reader or writer (achievements, leaderboards, follows, devices, notification templates, audit logs…) |
| `packages/assets` | whole package imported by nothing; audio files now exist but `SoundManager` still has no consumer, `sound_enabled` defaults to `false` |
| `packages/ui` | 11 of 28 components unreferenced; near-duplicates (`Celebration`/`ConfettiCelebration`, `ProgressBar`/`ProgressRing`) |
| `packages/metrics` | 17 of 25 exports unused, including `ConsistencyAnalyzer` — which is why `consistency` and `rawWpm` are still sent as `finalAccuracy` / `finalWPM` |
| `packages/auth` | 26 of 28 exports unused: **COPPA consent, SSO and `permissions.ts` are all inert**, so the K-12 compliance story is prose, not enforcement |

**12. Test coverage is lopsided.** 474 tests is a real improvement (291 in October), and the PGlite
migration harness is genuinely good. But: `auth` and `ui` still run `--passWithNoTests`, there are no
DOM/component tests and no e2e, and the untested set includes the auth middleware, all 21
organisations routes, the Stripe webhook, and `PUT /sessions/:id` — i.e. the findings above are
untested rather than unexpected.

### P2 — documentation and hygiene

**13. README and `docs/architecture.md` describe a different system.**

| Documented | Actual |
| --- | --- |
| API on Cloudflare Workers | Hono mounted as a SvelteKit fallback route |
| Hyperdrive bindings, 3 regions (EU/US/AF), regional residency routing | one `DATABASE_URL`; `homeRegion` never selects a database |
| Cloudflare R2 / Queues / KV | unused; no `wrangler.toml` exists anywhere |
| Upstash Redis cache + rate limiting | in-process `Map` |
| Hetzner / Vultr Postgres | DigitalOcean managed cluster since 2026-10-02 |
| `cp apps/api/.dev.vars.example apps/api/.dev.vars` | that file does not exist |
| `docs/compliance.md`, `docs/agent-assignments.md` | referenced, do not exist |
| Sentry absent (completion-audit §4) | contradicted by the same document's §0.1 — Sentry is wired |

**14. `session-handoff.md` is a month stale.** It says "`master` is level with `origin/master`" and
"CI is green"; master is 3 ahead and HEAD is red. It remains accurate on the deep gotchas (BOMs,
Svelte 5 whitespace, `.vite` cache), which are worth keeping.

**15. Config drift at the deploy boundary.** `vercel.json` sits at the repo root, but the linked
Vercel project's `rootDirectory` is `apps/web` — Vercel reads `vercel.json` from the root directory,
so that file's `buildCommand`, `regions`, and `functions` block are probably inert. Node versions are
inconsistent in four places: `.nvmrc` 20.18.2, `engines >=20`, Vercel project `24.x`, adapter/runtime
`nodejs22.x`.

**16. Working-tree hygiene.** Build output is on disk (`apps/web/.vercel/output`, ~39 MB), four
`practice-*.log` files sit at the repo root, `tmp/` holds screenshots and gate logs, and
`apps/web/.env.local` + `.vercel/.env.production.local` hold production Clerk and database
credentials (gitignored — correct, but they are live secrets on a workstation shell, and the
`STRIPE_*` values in the latter are placeholders).

## 5. What is genuinely good

Worth saying plainly, because the findings above are loud:

- The **core loop works in production**: lesson → type → score → submit → progress, against a
  seeded database, with 31 languages and 298 lessons.
- The **typing kernel** (`typing-session.ts`) scores by physical key against grapheme units and is
  composition-aware — a genuinely non-trivial multilingual design, not a toy.
- The **PGlite integration harness** applies the real migrations in journal order and already caught
  a 42P10 bug that made every session submission a 500. That is testing done right.
- **Idempotency**, bounded JSON bodies, the i18n catalog parity test, layout-independent keystroke
  recording, and the Sentry seam with a delivery test are all above the bar for a project this size.
- `docs/completion-audit.md` is an unusually honest artifact. Its analysis holds up; it is the *code*
  that has moved past it, not the other way round.

## 6. Suggested sequence

1. Fix the 2 lint errors; push all 3 commits; confirm CI run #109 green.
2. Fix the `PUT /sessions/:id` ownership check and add the ownership test.
3. Add the missing paths to the authenticated-target allowlist (and a test that every RPC path a page
   uses is allowlisted — that class of bug will recur).
4. Bind invitation acceptance to the invitee's email; add authz tests.
5. Redeploy from the pushed, green commit — production should never lead `origin/master`.
6. Add `build` to CI, and make the deploy path refuse a dirty tree.
7. Rewrite README + `docs/architecture.md` to the Vercel/Postgres reality, or delete the claims that
   cannot be honoured yet. Refresh `session-handoff.md`.
8. Then the P1 queue: seat revocation on cancel/failure, `client.ts` type restoration, per-request
   pool reuse, durable rate limiting, webhook tests.

## How this was verified

Gates were run uncached (`turbo run typecheck|lint|test|build --force`, logs in `tmp/gate-*.log`);
production was probed with plain HTTP requests; source claims were read at the cited lines.
Three claims from delegated review were checked and one was **rejected**: a reported
`svelte-check` failure on `org/+page.svelte` reading `OrgSettings` fields does not exist — typecheck
passes 9/9, because that payload is read from an untyped `Response.json()`, not the typed client.
