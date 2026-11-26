# Session handoff

State at the end of the 2026-11-26 session. Written so a fresh session can continue without
re-deriving it. **This is a snapshot** — check `git status`, `git log` and CI before trusting the
numbers below.

## Where things stand

| Item | Value |
| --- | --- |
| Branch / HEAD | `master` @ `37f832b` — "fix(web): call the settings endpoints on their real paths" |
| vs. remote | **level with `origin/master`** (`37f832b`); no unpushed commits |
| CI | run #109 (`e731fb7`): success. Run #110 (`37f832b`): **success** |
| Production | https://www.typingscholar.com — `/api/health` 200, `/api/v1/lessons` 200 with 298 lessons |
| Production build | `/_app/version.json` stamped 2026-11-26T19:54:55Z (`37f832b`), 13 s after the push — the P0 fixes are live |
| Working tree | code clean; only this docs rewrite (README, architecture, this file) uncommitted |
| Deploy path | push to `master` → Vercel Git integration, region `fra1`, **not gated by CI** |

The gate is `pnpm exec turbo run typecheck lint test build --force` (four tasks, not three). It was
green for both `e731fb7` (run #109) and `37f832b` (run #110), and CI has included `build` since
`671d39c`.

The previous revision of this file was a month old and wrong in both headline claims — it said
`master` was level with `origin/master` and CI was green while the branch was 3 ahead and red. Those
three commits, the two lint errors and the P0 fixes are now all pushed.

## What landed recently

| Commit | Date | Change |
| --- | --- | --- |
| `a44d05b` | 2026-11-26 | `PUT /sessions/:id` now scopes the update to the caller — closes the review's P0 IDOR |
| `4321e7e` | 2026-11-26 | Invitation acceptance bound to the invited (and verified) mailbox; class must belong to the inviting org |
| `ea16cf3` | 2026-11-26 | Browser allowlist adds org classes/invitations/settings + invitation accept — the endpoints are no longer synthetic-403s |
| `37f832b` | 2026-11-26 | Settings page calls the real endpoint paths |
| `e731fb7` | 2026-11-26 | Committed the repo/project review |
| `671d39c` | 2026-11-26 | CI now runs the production build |
| `80a052b` | 2026-11-26 | `TypingInput` lint fix (the 2 errors that made HEAD red) |
| `e51b3f1` | 2026-10-21 | Practice layout + natural sentences (the review's HEAD) |
| `0798cbc` | 2026-10-20 | Require Stripe checkout before granting subscriptions/seats |
| `45a54e3` | 2026-10-20 | Organisation invitations, classrooms, learner workflows |

[`project-review-2026-11-26.md`](project-review-2026-11-26.md) is the evidence base for the
list below; it was written at `e51b3f1`, so re-read the code before trusting any `file:line` that
the four fix commits may have moved.

## What is still open

| Priority | Item | Where |
| --- | --- | --- |
| P1 | Paid seats survive cancellation/non-payment; seat allocation never consults subscription status; only seat *increase* is checkout-gated | `apps/api/src/routes/billing.ts` |
| P1 | API contract unchecked: the 1,200-line RPC client is `@ts-nocheck` | `apps/api/src/client.ts` |
| P1 | A new Postgres client is created per API request and never closed | `apps/api/src/middleware/regional-routing.ts` |
| P1 | Rate limiting is a per-instance `Map`; Upstash is a comment only | `apps/api/src/middleware/ratelimit.ts` |
| P1 | Stripe webhooks untested; implemented over `db: any` casts | `apps/api/src/routes/billing.ts` |
| P1 | `POST /contact` sends email unauthenticated; falls back to a personal Gmail when env is missing | `apps/api/src/routes/contact.ts` |
| P1 | Half-built surfaces still shipped: the certificate page renders live stats but there is no `certificates` table and no verify URL; several gamification/notification tables have no reader or writer; `packages/assets` has no runtime consumer; parts of `packages/ui` and `packages/metrics` are unused | review §11 |
| P1 | `consistency` and `rawWpm` are still faked as `finalAccuracy`/`finalWPM` on both drill pages | `(app)/practice`, `(app)/learn/[lessonId]` |
| P1 | COPPA, SSO and `permissions.ts` in `packages/auth` are imported by nothing | `packages/auth/src` |
| P2 | Deploy is independent of CI: a red commit reaches production | Vercel Git integration |
| P2 | Node version drift in four places: `.nvmrc` 20.18.2, `engines >=20`, Vercel `24.x`, runtime `nodejs22.x` | repo/Vercel |
| P2 | Prettier not enforced (21+ files unformatted at the old HEAD) | deliberate |
| P2 | Live secrets sit in gitignored local files (`apps/web/.env.local`, `.vercel/.env.production.local`) on this workstation | do not commit or paste |
| data | Pre-cutover restored dump has empty `user_progress`, `daily_stats`, `streaks`, `user_xp`, `key_mastery`; not backfilled | `docs/database-cutover.md` |

## Open product decisions

1. **Seat revocation.** Decide the policy before patching billing: on cancellation / `past_due` /
   `incomplete`, are paid seats revoked immediately, at period end, or never? The P1 above is a
   product question first.
2. **Durable rate limiting.** Upstash, a Vercel/edge primitive, or accept that the in-process `Map`
   only stops accidents. Anything durable is a new dependency and a new secret.
3. **Codex `dbde` governance stack.** A large unmounted worktree (`~/.codex/worktrees/dbde`):
   canonical billing pipeline, privacy lifecycle, adult eligibility. Its own manifest declares all
   nine gates blocked. A product decision: adopt, cherry-pick, or abandon.
4. **Codex `caf3` worktree.** `apps/api/src/routes/lessons.commerce.test.ts` in that worktree is
   referenced by no git ref — the only orphan of that set. Keep as reference or delete.
5. **Auth provider portability.** Clerk lock-in is small on the server (one `verifyToken` in
   `packages/auth/src/clerk.ts`, one consumer in `apps/api/src/middleware/auth.ts`) and centralised
   on the client (`createAuthenticatedFetch`). Data uses internal UUIDs, not `clerkId`. Do not
   migrate now; buy portability instead: generalise `users.clerkId`, move COPPA birth
   year/consent out of Clerk `publicMetadata`, and put one adapter in front of `svelte-clerk`.
6. **Multi-region / data residency.** The docs now state the truth: one cluster, one region. If
   K-12 or institutional customers demand residency, that is a project, not a config change.
7. **Which half-built surfaces ship.** Certificates, gamification, org policies and `packages/assets`
   are either finished or hidden; right now they are visible but partial.

## Typing engine — current truth

`apps/web/src/lib/typing/typing-session.ts` is the single scoring kernel; practice, learn and the
onboarding placement test all go through it. Scoring is physical-key-against-grapheme and
composition aware.

Still not done: `consistency`/`rawWpm` are faked (above); the placement test has **no capture
field**, so composition is not scored there; no real OS IME (Korean, pinyin, macOS Indic) has been
exercised — only synthetic composition events. Still unused under `apps/`: `KeystrokeAnalyzer`,
`HesitationDetector`, `SessionRecorder`, `RTLHandler`, `CharComparator`, and `applyStrictCommittedText`
outside its own test.

## Gotchas that will bite a fresh session

- **BOMs.** 36 tracked files under `apps/` and `packages/` start with a UTF-8 BOM (for
  example `apps/web/src/app.d.ts`, `apps/web/src/routes/(app)/+layout.svelte`,
  `apps/web/src/routes/privacy-policy/+page.svelte`). The edit tools strip BOMs, which turns a
  two-line change into a whole-file diff. Compare with `git show HEAD:<path>` and restore with
  `[System.IO.File]::WriteAllText($p, $text, (New-Object System.Text.UTF8Encoding($true)))`. This
  docs rewrite has no BOM in any of the three files; `README.md` and `docs/architecture.md` do use
  CRLF in the working tree.
- **`packages/ui` changes need a dev-server restart with a cleared dep cache.** Vite pre-bundles the
  workspace package into `apps/web/node_modules/.vite/deps/@typeforge_ui.js`, and editing
  `packages/ui` does **not** invalidate it. Symptom: the old component keeps rendering. Fix:
  `Remove-Item -Recurse -Force apps/web/node_modules/.vite`, then restart `vite dev`.
- **Svelte 5 whitespace.** Template indentation inside an element becomes a real text node. A prompt
  rendered one unit per span shows a space between every letter if the expression is put on its own
  line; an `{#if}` next to a text expression emits an extra space node. Keep the prompt `{#each}` on
  one line. `TypingInput.svelte` is long on purpose.
- **`apps/web` type-checks `apps/api`.** `svelte-check` pulls API sources in through the
  `@typeforge/api` path mapping. `apps/api/src/client.ts` is `@ts-nocheck`, so client/route drift is
  invisible to every gate. Use `parsedBody.ok === false`, not `!parsedBody.ok`, for narrowing.
- **Don't run `prettier --write` broadly.** Most page files were unformatted before this work;
  formatting them buries real changes. Wrap only new lines.
- **Catalog invariants.** All **16** catalogs under `apps/web/messages/` must keep identical key
  sets (en.json has **620** keys at this HEAD), intact placeholders/template tokens, no HTML drift,
  no mojibake, and values that differ from English unless allowlisted. `apps/web/src/lib/i18n/catalogs.test.ts`
  enforces this. `recovery_*` keys were removed from the invariant list once translated — do not
  re-add them.
- **Body caps.** `BOUNDED_JSON_BODY_POLICIES.sessionSubmission` and `keystrokeBatch` are **2 MiB**
  with proportional node caps (`2_097_152` bytes, 262,144 nodes). The old 256 KiB silently rejected
  long drills with a 413; a test asserts the headroom — do not tighten it.
- **Idempotency keys.** The client key is `session:<scope>:<uuid>` from
  `apps/web/src/lib/api/idempotency.ts`; the server stores a versioned SHA-256 plus a payload
  fingerprint. Pass it as `header: { 'Idempotency-Key': key }` in the Hono RPC args (not as a
  `RequestInit`). Integration tests now cover replay and key reuse against Postgres-in-PGlite.
- **Keystroke payloads carry the layout's character, not the OS's.** `attempt.produced` is what the
  active layout prints for the pressed physical key, so stored `character`/`expected` stay
  comparable across OS layouts. One session record is written per scored unit, so a multi-unit IME
  commit produces several records.
- **Migration journal is at `0004`** (five migrations, `0000`–`0004`). `db:generate` works offline
  from the schema; the PGlite harness replays the committed migrations, and the production database
  was migrated during the 2026-10-02 cutover. Never run `drizzle-kit push` against the managed
  cluster — use `db:migrate`, and try a migration on a throwaway database first.
- **Env loading.** Vite loads `apps/web/.env` automatically. The root `.env.example` is a contract
  only; nothing in the repo auto-loads a root `.env`, so export `DATABASE_URL` (and friends) into
  the process environment for `pnpm dev` and the `db:*` scripts.
- **CI status is public** without auth:
  `https://api.github.com/repos/ronslink/TypeForge/actions/workflows/249489584/runs`. Workflow id is
  historical; run numbers are continuous (#109 succeeded on `e731fb7`, #110 on `37f832b`).
- **Deploy verification.** Push triggers Vercel immediately; CI runs in parallel. Check what is
  actually live with `https://www.typingscholar.com/_app/version.json` (ms epoch build stamp) and
  the `x-vercel-id` response header (region `fra1`). Do not assume a pushed commit is deployed
  until the stamp matches.
- **Browser verification recipe.** The `browser` tool session is read-only (no clicks/typing).
  Playwright is installed globally, not in this repo — import it from
  `file:///C:/Users/ronon/AppData/Roaming/npm/node_modules/@playwright/test/node_modules/playwright/index.mjs`,
  launch `chromium`, and drive `http://localhost:5173` from a throwaway script. Clear `.vite` first
  (see above). Locators: `page.locator("button").filter({ hasText: "..." })`; `getByRole` with an
  exact name does not match these cards, and `element.click()` inside `page.evaluate` does not
  trigger Svelte's delegated handlers — use a real `locator.click()`.

## Running it locally

```bash
pnpm install
cp apps/web/.env.example apps/web/.env     # set PUBLIC_CLERK_PUBLISHABLE_KEY + CLERK_SECRET_KEY
export DATABASE_URL="postgresql://…@<host>:25061/typeforge?sslmode=require"
pnpm db:migrate && pnpm db:seed
pnpm dev                                  # web app + mounted API on http://localhost:5173
```

Without Clerk keys every request throws in `hooks.server.ts`, so there is no UI and no e2e — that is
also why the e2e suite does not exist yet (see `docs/completion-audit.md`).
