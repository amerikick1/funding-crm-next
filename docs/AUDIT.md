# Allstate Fund Pros CRM — system audit

**Repository:** [mareyam/funding-crm-next](https://github.com/mareyam/funding-crm-next)  
**Commit audited:** `593bcdd` (`main`, 2026-12-29)  
**Live host checked:** https://allstatefundpros.up.railway.app  
**Audit date:** 2026-12-28  
**Scope:** read-only review of the whole codebase, migrations, tests, build, dependency audit, and unauthenticated live HTTP checks. Application code was not changed.

This report covers architecture, security, correctness, data integrity, integrations, performance, build/deploy health, and UX gaps. Every finding lists severity, file and line references, impact, and a concrete fix. Claims are marked **Verified** when confirmed in source, by running the code, or by a live HTTP check. **Unverified** means the live database, Railway environment, or a signed-in session was not inspected.

---

## Executive summary

The live product is a full brokerage CRM: Next.js App Router, Supabase Auth + Postgres + Storage, Google Sheets/Gmail, Jotform, Claude/OpenAI document reading, nurture email, social publishing, and a VAPI dialer. It is **not** the “Phase 1 UI only / localStorage / not deployed” app described in `README.md`.

The security baseline for signed-in CRM pages is real: `proxy.ts` refreshes the session, unsigned visitors are sent to `/login?next=…`, API routes generally re-check the user, and Row Level Security plus a later 7-role `access` model limit deal visibility. Token encryption (AES-256-GCM) and webhook SSRF checks are in place. `npm run typecheck` and `npm run build` both succeed.

The highest risks are operational and authorization, not missing login screens:

1. **Open signup still auto-joins any confirmed account to the first workspace as an agent/rep.** Combined with public `/signup` (verified live), a stranger can become a team member.
2. **Nurture sending ignores `send_enabled`.** The comment and settings UI say nothing is sent unless the switch is on; `tick()` always calls `sendDue()`.
3. **Cron routes fail open** when `CRON_SECRET` is unset, and the SQL timers call old Vercel URLs with no `Authorization` header.
4. **The dialer uses a second Supabase project with the service-role key** and no workspace filter. Any signed-in member can read and write prospects and call history.
5. **VAPI is available to every write role**, calling hours always return allowed, and any writer can change the shared assistant prompt or place calls.
6. **Client sync is last-write-wins** over a full in-memory snapshot. An open tab can overwrite Gmail/sheet updates. Task deletes from React never call `save()`.
7. **Tests fail (2 of 29).** There is no lint script, no CI workflow, and no Railway config in the repo.

Until open signup, nurture send gating, cron auth, and the dialer/VAPI surfaces are closed, treat the live CRM as reachable by anyone who can create an account, and treat outbound email/calls as weakly gated.

### What was actually run

| Check | Result |
|---|---|
| `npm install` | Succeeded (312 packages) |
| `npm run typecheck` | **Passed** |
| `npm run build` (Next.js 16.5.1) | **Passed** — 99 routes |
| `npm test` | **Failed** — 27 passed, 2 failed |
| `npm audit` | **3 issues**: 2 high, 1 moderate (all via `exceljs`) |
| Lint | **No `lint` script** and no ESLint config |
| Live `/login`, `/signup`, `/reset-password`, `/privacy` | HTTP 200 |
| Live `/deals` unsigned | HTTP 307 → `/login?next=%2Fdeals` |
| Live `/api/notifications` unsigned | HTTP 401 |
| Live security headers | No `Strict-Transport-Security`, CSP, `X-Frame-Options`, or `X-Content-Type-Options` on `/login` |
| Live `/legacy/crm-engine.js` unsigned | HTTP 200 (public static file) |

Production `CRON_SECRET`, live `grant_membership`, live `cron.job` rows, and signed-in CRM screens were **not** inspected.

---

## Top 10 prioritized fixes

| # | Severity | Fix | Why first |
|---|---|---|---|
| 1 | Critical | Close open signup. Require an invite (or a domain allowlist). Disable public `/signup` until then. Review current `members` for unknown accounts. | Anyone who confirms email or Google can join the workspace. |
| 2 | Critical | Enforce `nurture_settings.send_enabled` in `tick()` / `sendDue()` before any Gmail send. | The kill switch does not stop merchant email. |
| 3 | Critical | Make cron auth fail closed. Point every `pg_cron` job at the Railway URL and send `Authorization: Bearer $CRON_SECRET`. Unschedule duplicate jobs. | Background jobs can be triggered by anyone if the secret is missing; if the secret is set, SQL timers get 403. |
| 4 | High | Put the prospects database behind workspace-scoped RLS (or drop the service-role client). Gate dialer GET/POST by role. | Any member can dump or mutate the shared calling list. |
| 5 | High | Restrict VAPI to dialer roles. Restore calling-hour checks. Bind `callId` / assistant updates to this workspace. Authenticate `/api/vapi/webhook` and add it to the public proxy list only after that. | Billing abuse, call enumeration, assistant takeover. |
| 6 | High | Stop client full-snapshot overwrite of server-owned fields. Persist React task deletes with `save()`/`rerender()`. Reload after Gmail/sheet updates. | Silent data loss and stale pipeline. |
| 7 | High | Verify Gmail Pub/Sub with Google’s signed JWT. Move the Jotform secret out of the query string. | Unauthenticated webhook abuse and secret leakage. |
| 8 | High | Repair `tests/calc.test.ts` and `tests/sections_offers.test.ts`. Add CI for typecheck, test, and build. | Pipeline math and offer-merge regressions are unguarded. |
| 9 | High | Align commission rounding (client whole dollars vs DB cents) and “today / this month” to `America/New_York`. | Wrong money and daily counts for anyone outside Eastern Time. |
| 10 | Medium | Rewrite `README.md` and `.env.example` for the real Railway + Supabase deploy. Add missing env vars. Remove committed merchant PII from `crm-engine.js`. | Operators cannot deploy or rotate secrets from the docs as written. |

---

## 1. Architecture overview

### 1.1 Stack (Verified)

| Layer | Choice |
|---|---|
| App | Next.js **16.5.1** App Router, React **19.3.1**, TypeScript (`strict`) |
| Auth / DB / files | Supabase (`@supabase/ssr`, `@supabase/supabase-js`), Postgres RLS, Storage buckets `deal-documents`, `social-media`, `backups` |
| AI | Anthropic SDK, optional OpenAI fallback (`lib/claude/server.ts`) |
| Spreadsheets / mail | Google OAuth, Sheets, Gmail, Drive watch, Pub/Sub |
| Other SaaS | Jotform, VAPI, Slack incoming webhooks, Facebook / Instagram / TikTok / LinkedIn / Threads / X |
| Hosting | Railway (`server: railway-hikari` on the live host). `vercel.json` still declares a daily cron. No `railway.json` or Dockerfile. |
| UI | React pages plus a 1,320-line legacy engine (`public/legacy/crm-engine.js`) that still owns `window.__CRM`, modals, `data-act` handlers, Copilot, search, and PDF viewing |

Scripts in `package.json`: `dev`, `build`, `start` (`next start -p 3000`), `typecheck`, `test`, `db:check`, `extract`. There is no lint script.

### 1.2 Request path (Verified)

1. `proxy.ts` (Next.js proxy / middleware) refreshes the Supabase session via `getClaims()`.
2. Unsigned page visits redirect to `/login?next=<path>`. Unsigned `/api/*` (except listed public hooks/crons) return 401.
3. `app/(crm)/layout.tsx` loads the active `members` row. No membership → `/no-access`.
4. `components/shell/DataBoot.tsx` loads the workspace into memory (`lib/crm/sync.ts` `load()`), then injects the legacy engine.
5. Every `save()` in the engine calls `window.__CRM_BOOT.persist(S)`, which diffs and upserts changed rows after 400 ms.

Live confirmation: unsigned `/deals` redirected to `/login?next=%2Fdeals`; unsigned `/api/notifications` returned 401.

### 1.3 Main modules (Verified)

| Area | Location |
|---|---|
| Auth screens | `app/(auth)/login`, `signup`, `reset-password`, `update-password`, `no-access` |
| Auth finish | `app/auth/callback`, `confirm`, `google/callback`, `signout`, `social/[network]/callback` |
| CRM pages | `app/(crm)/*` — Home, Leads, Deals, Deal, Contacts, Intake, Tasks, Calendar, Fit, Lenders, Documents, Submissions, Offers, Rules, Dialer, Marketing, Social, Commissions, Reports, Automations, Nurture, Jotform, Google, Permissions, Changes, Settings |
| Sync / calc | `lib/crm/sync.ts`, `lib/crm/calc.ts`, `lib/crm/store.ts`, `lib/crm/access.ts` |
| Google | `lib/google/*` |
| Jobs | `lib/jobs/queue.ts`, `lib/jobs/recover.ts`, `app/api/jobs` |
| Nurture / workflows | `lib/nurture/*`, `lib/workflows/*` |
| Dialer | `app/api/dialer`, `app/api/vapi`, `lib/supabase/prospects-db.ts` |
| Schema | `supabase/migrations/` — 53 SQL files from `20261212000001` through `20261227000001` |

### 1.4 Data model (Verified from migrations)

**Identity:** `workspaces`, `profiles`, `members` (`role` owner/agent **and** `access` global_admin/admin/manager/rep/processor/accounting/viewer), `invites`.

**Pipeline:** `pipeline_stages`, `products`, `lenders`, `merchants`, `leads`, `deals`, `submissions`, `offers`, `fundings` (commission generated as `round(amount * points / 100, 2)`), `documents`, `activities`, `deal_notes`, `tasks`, `calendar_events`.

**Work:** `contacts`, `intake_items`, `calls`, `conversations`, `messages`, `do_not_call`, `campaigns`, `ads`, `automation_runs`, `audit_log`, `notifications`, `change_log`.

**Integrations:** `integrations`, `webhooks`, `google_connections`, `sheet_sources`, `sheet_imports`, `jotform_submissions`, `email_suggestions`, `nurture_*`, `email_workflow_*`, `social_*`, `job_items`, `stip_requests`, `dialer_sessions`, `ai_usage`, `psf_emails`.

**Storage:** private `deal-documents` (50 MB after `20261215000016`), `social-media` (50 MB, jpeg/mp4/quicktime), `backups`.

Most business tables cascade from `workspaces`. Deal children cascade from `deals`. Lenders on submissions/offers are `ON DELETE RESTRICT`. App records also carry `code` (e.g. `D-1001`) and `extra` JSON.

### 1.5 External integrations (Verified)

- **Supabase Auth:** email/password and Google (`Continue with Google` / `Sign up with Google`).
- **Google:** connect is Global Admin (`globalContext`). Scopes in `lib/google/server.ts` lines 8–14: `openid`, `email`, full `spreadsheets`, `drive.metadata.readonly`, `gmail.readonly`, `gmail.compose`. Refresh tokens stored AES-256-GCM (`lib/google/crypto.ts`).
- **Gmail:** inbox sync, Pub/Sub webhook, drafts, optional direct send (`lib/google/outbox.ts`) from `info@` with BCC to Maryam and Christine. Direct send stays off until a test email is checked (`mail_direct`).
- **Sheets:** lender criteria import, Funding Book read/write, social Posts tab, nurture merchant sheet.
- **Jotform:** API key + webhook; submissions processed into deals.
- **Claude / OpenAI:** document read, email suggestions, nurture reply classification.
- **VAPI:** outbound calls from `/api/vapi`.
- **Social networks:** OAuth connect + 5-minute publisher.
- **Slack:** encrypted webhook URLs in `integrations`.
- **Outbound CRM webhooks:** `app/api/webhooks/send` with HTTPS + private-IP checks.
- **GHL:** no GoHighLevel client or webhook was found in this repo.

### 1.6 Environment variables

**Listed in `.env.example`:** `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY` (commented; code actually reads `SUPABASE_SERVICE_ROLE_KEY`), `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_TOKEN_KEY`, `JOTFORM_API_KEY`, `JOTFORM_WEBHOOK_SECRET`, social app ids/secrets, `ANTHROPIC_API_KEY`.

**Used in code but missing from `.env.example` (Verified grep of `process.env`):**

| Variable | Role |
|---|---|
| `SUPABASE_SERVICE_ROLE_KEY` | Admin jobs, queue, nurture worker, webhooks |
| `PROSPECTS_SUPABASE_URL` / `PROSPECTS_SUPABASE_SERVICE_ROLE_KEY` | Dialer prospects DB |
| `CRON_SECRET` | Cron auth (optional in code — see finding S2) |
| `APP_URL` | OAuth redirects, sheet watches, alert links |
| `GMAIL_PUBSUB_TOPIC` | Gmail watch + webhook project check |
| `VAPI_PRIVATE_KEY` / `VAPI_ASSISTANT_ID` / `VAPI_PHONE_ID` | Dialer |
| `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_PROFILE` / `CLAUDE_MODEL_*` / `CLAUDE_MAX_TOKENS_DOCS` | Claude tuning |
| `OPENAI_API_KEY` / `OPENAI_MODEL` | Fallback model |
| `DEV_NO_AUTH` | Local login bypass (disabled when `NODE_ENV === 'production'`) |
| `NEXT_PUBLIC_CONTACT_EMAIL` | Legal pages |

---

## 2. Security

### S1 — Critical — Open signup joins any confirmed account to the workspace

**Verified.** Latest `private.grant_membership` is in `supabase/migrations/20261215000023_link_team_by_name.sql` lines 50–51:

```sql
insert into public.members(workspace_id, user_id, role, name, email)
values (ws, u.id, 'agent', nm, u.email);
```

The earlier invite-only rule was replaced by `20261214000014_open_signup.sql`. Live `/signup` returns 200 and still says “Agents join from an invite” (`app/(auth)/signup/page.tsx` line 42), which does not match the database function.

After `20261223000044_permissions.sql`, new members default to `access = 'rep'`. A rep sees only their own leads and deals, but they are still a workspace member: they can call write APIs that only check `canWrite` (Claude JSON, VAPI, deal activity), and they can hit `/api/dialer`, which only checks membership.

Company-domain Google sign-in can also attach a login to an unlinked team row when the first name matches exactly one person (`link_team_by_name.sql` lines 37–47).

**Impact:** Account creation is enough to enter the brokerage workspace. Combined with S4/S5, a new rep can place VAPI calls and read the prospects database.

**Fix:** Restore invite-only `grant_membership`. Turn off public signup in the UI and in Supabase Auth. Audit `members` for unknown emails. Restrict Google login to the company domain if that is the intended policy. Update the signup copy.

**Unverified:** the function body currently installed on the live Supabase project.

---

### S2 — Critical (if unset) / High (timer mismatch) — Cron auth fails open; SQL timers omit the secret and target old hosts

**Verified in code.** All three cron routes use the same pattern (`app/api/cron/daily/route.ts` lines 11–12, `hourly` 21–22, `social` 11–12):

```ts
const want = process.env.CRON_SECRET;
if (want && req.headers.get('authorization') !== `Bearer ${want}`) return new Response('not allowed', { status: 403 });
```

`proxy.ts` line 6 lists these paths as public. If `CRON_SECRET` is missing, the handler runs with the service role: Gmail/Jotform/sheets sync, nurture, workflows, backups, social publish.

SQL timers (`20261215000026`, `00032`, `00037`, `20261224000051`) call:

- `https://funding-crm-next.vercel.app/api/cron/hourly`
- `https://funding-crm-allstatefundpros.vercel.app/api/cron/hourly`
- `https://funding-crm-next.vercel.app/api/cron/social`

They use `net.http_get` with **no** Authorization header. `00032` schedules `crm-hourly-sheet-sync` again without `unschedule`. `00037` adds a second job `crm-15-min-sync`.

**Impact:** Two failure modes. Secret unset → public trigger of privileged jobs. Secret set → Supabase timers receive 403 and catch-up sync/nurture/social stop unless something else calls Railway. Duplicate jobs multiply load if the old Vercel hosts still answer.

**Fix:** Fail closed (`if (!want || header !== …) 403`) and compare with `timingSafeEqual`. One job name per task, `unschedule` then `schedule`, Railway URL, Bearer secret (store the secret in Vault / `private.app_secrets`, not in the migration text). Confirm `CRON_SECRET` on Railway.

**Unverified:** whether Railway currently has `CRON_SECRET`, and which `cron.job` rows exist in production. Cron URLs were not requested, to avoid starting production jobs.

---

### S3 — High — Prospects database uses the service role with no tenant filter

**Verified.** `lib/supabase/prospects-db.ts` lines 6–12 create a service-role client. `app/api/dialer/route.ts` `memberContext()` (lines 10–16) only checks that the user is an active member — not `canWrite`, not role. GET lists `prospect_lists`, `prospects`, and `call_history` with no `workspace_id`. POST can insert prospects, create lists, import CSV rows, and copy CRM deals into that store (`create_list_from_crm`, lines 245–280). Viewers and accounting can do this.

**Impact:** Any signed-in member can read or change the entire calling database. If that Supabase project is shared, this is cross-tenant.

**Fix:** Use a user-scoped key plus RLS, or stamp every prospects row with `workspace_id` and filter on it. Require a dialer-capable role. Stop using the service role from a browser-triggered route.

---

### S4 — High — VAPI actions are under-authorized; calling hours always allow; webhook has no secret

**Verified.** `app/api/vapi/route.ts`:

- Any `canWrite` member (includes reps) may `make_call`, `list_calls`, `get_call`, `end_call`, `update_assistant` (lines 21, 49–131).
- `get_call` / `end_call` take an arbitrary `callId` on the shared VAPI key. No ownership check.
- `update_assistant` can replace the system prompt (lines 119–130).
- `check_calling_hours` always returns `allowed: true` and `00:00–23:59` (lines 43–46). A later commit message says “remove time restrictions”; the TCPA/state windows in the legacy dialer are therefore bypassed for VAPI.

`app/api/vapi/webhook/route.ts` accepts any JSON and only `console.log`s. It is **not** in `proxy.ts` `PUBLIC`, so live VAPI callbacks currently receive 401. That is a functional gap today and an auth gap if the path is opened later without a signature.

**Impact:** Call-cost abuse, transcript/cost leakage, assistant takeover, after-hours dialing.

**Fix:** Limit VAPI to roles that may dial. Store call IDs against the workspace/member. Enforce calling hours server-side. Verify VAPI webhook signatures. Do not add the webhook to `PUBLIC` until that check exists.

---

### S5 — High — Gmail Pub/Sub webhook is not cryptographically verified

**Verified.** `app/api/webhooks/gmail/route.ts` lines 13–21 only check that `subscription` starts with `${GMAIL_PUBSUB_TOPIC project}/subscriptions/` and that the decoded email matches a stored connection. There is no Google OIDC/JWT check.

The comment is right that the body is not written into the CRM. A forged POST still starts `gmailJob` with the service role (Gmail read, matching, AI-related processing, Funding Book write).

**Impact:** Quota burn, job-queue load, and repeated privileged sync if the project id and a connected mailbox are known or guessed.

**Fix:** Verify the Pub/Sub push JWT (`aud`, issuer, expiry). Optionally require a high-entropy query token as well.

---

### S6 — High — PostgREST `.or()` filter injection via `search`

**Verified.** User search is interpolated into PostgREST filters:

- `app/api/dialer/route.ts` lines 37, 48, 63, 74
- `app/api/workflows/route.ts` line 51

Example: `` q.or(`name.ilike.%${search}%,…`) ``. Characters such as `,` `.` `)` can change the filter.

**Impact:** Unexpected rows, query errors, or a broader match than the UI intended. This is authenticated, so it is High rather than Critical.

**Fix:** Reject or escape PostgREST reserved characters, or use a parameterized RPC.

---

### S7 — High — Permissions allowlist is API-only

**Verified.** The Permissions page and `app/api/permissions/route.ts` require `canPermissions` (Global Admin **and** `info@` or `christine@`, `lib/crm/access.ts` lines 27–29). The database function `public.set_member_access` (`20261223000044_permissions.sql` lines 309–315) only checks `private.is_global(ws)`. Any Global Admin can call the RPC with the browser Supabase client.

**Impact:** A second Global Admin can change roles without going through the two-email gate.

**Fix:** Enforce the same allowlist (or a dedicated capability flag) inside `set_member_access`.

---

### S8 — Medium — `x-forwarded-host` trusted for OAuth redirects

**Verified.** `app/auth/callback/route.ts` lines 7–9, `app/api/google/connect/route.ts` lines 10–15, Google/social callbacks, and social connect build `origin` from `x-forwarded-host` when present.

**Impact:** If a proxy ever forwards a client-supplied host, OAuth `redirect_uri` and post-login redirects can be pointed at another site.

**Fix:** Prefer a configured `APP_URL`. Allowlist hosts. Ignore forwarded host unless the platform is known to overwrite it.

---

### S9 — Medium — Jotform webhook secret in the query string; first workspace always used

**Verified.** `app/api/webhooks/jotform/route.ts` lines 12–13 compare `?secret=` with `!==` (not constant-time). `app/api/jotform/webhooks/route.ts` line 14 registers that URL with Jotform. The handler always loads `workspaces order by created_at limit 1` (lines 21–22). Fallback `jotform_ingest` is granted to `anon` (`20261214000015_jotform.sql` lines 48–49) and is secret-gated in SQL.

**Impact:** Secret leakage via logs, Referer, and browser history. Multi-workspace routing is impossible.

**Fix:** Send the secret in a header. Use `timingSafeEqual`. Bind the hook to a workspace id. Rotate the secret if URLs were logged.

---

### S10 — Medium — Claude JSON route accepts large arbitrary prompts

**Verified.** `app/api/claude/json/route.ts` lines 12–26: any write role, prompt up to 400,000 characters, up to 20 images, no app-level quota.

**Impact:** Cost denial-of-wallet against `ANTHROPIC_API_KEY` / OpenAI.

**Fix:** Per-user and per-workspace quotas, smaller limits, and deal-scoped server prompts instead of client-supplied instructions.

---

### S11 — Medium — Reports and social sheet reads use the workspace Google token for any member

**Verified.** `app/api/reports/sheet-stats/route.ts` lines 10–25: any member, hardcoded Funding Book spreadsheet id, service-role Google token. Comment: “Any team member can see these numbers.” `app/api/social/sheet/route.ts` GET is also any member.

**Impact:** Reps and viewers can read sheet rows (sources, volumes, post copy) that Postgres RLS would hide.

**Fix:** Gate Funding Book stats with `canMoney` or `canSettings`. Gate social sheet reads with the social assign/settings roles.

---

### S12 — Medium — No application rate limiting; missing browser security headers

**Verified by absence** in app code. Live `/login` response had no HSTS, CSP, `X-Frame-Options`, or `X-Content-Type-Options`. `next.config.ts` only sets `poweredByHeader: false`.

**Impact:** Credential stuffing, webhook/cron spam, clickjacking, weaker XSS containment.

**Fix:** Edge rate limits on `/login`, `/signup`, webhooks, cron, Claude, and VAPI. Add standard security headers in `next.config.ts`.

---

### S13 — Medium — `role` vs `access` widens “owner” APIs

**Verified.** Permissions migration maps `admin` → `role = 'owner'` so old checks keep working (`20261223000044_permissions.sql` lines 8–9, 301). `ownerContext()` (`lib/google/server.ts` lines 31–38) allows any `role === 'owner'`, so **Admin** can run Gmail sync, Jotform process, nurture, jobs, and Slack alerts. Google *connect* uses `globalContext` (Global Admin only). The Google page UI is further limited to two emails (`components/pages/GooglePage.tsx` lines 35, 43).

**Impact:** Broader than “owner only” comments. Confirm whether Admin should operate Gmail/nurture.

**Fix:** Switch remaining `role === 'owner'` checks to the intended `access` helpers.

---

### S14 — High — Hardcoded merchant PII and staff identifiers in the public engine file

**Verified.** `public/legacy/crm-engine.js` line 1306 includes live-looking fixes, for example phone `(603) 677-6598`, email `Snsconstruction603@myyahoo.com`, contact name `John Carberry`, deal ids, and member UUID `98124fb1-1512-44b4-90a2-dd373c15c2d3`. `proxy.ts` matcher **excludes** `legacy/`, so this file is served without login. Live check: `GET https://allstatefundpros.up.railway.app/legacy/crm-engine.js` returned HTTP 200 and 309,665 bytes with no session. `lib/google/outbox.ts` and `lib/alerts/docCheck.ts` hardcode staff emails.

The original seed (`data/legacy-seed.cjs`) is gitignored. These boot-time patches are not.

**Impact:** Merchant contact data is world-readable on the live host. Staff emails reveal org structure.

**Fix:** Move remaining one-shot data fixes into SQL migrations. Serve the engine only to signed-in users, or strip PII from the public file.

---

### S15 — Low — Open redirect hardening is mostly correct

**Verified.** `safeNext` (`components/auth/AuthCard.tsx` lines 123–125) and callback/confirm `next` require a path starting with `/` and not `//`. Live `/deals` produced `/login?next=%2Fdeals`. Residual risk: unusual paths such as `/\evil`.

**Fix:** Also reject `\` and encoded variants; allow only same-origin relative paths.

---

### S16 — Low — CSRF relies on SameSite cookies

**Verified by design.** State-changing APIs use the Supabase session cookie. There are no CSRF tokens. SameSite=Lax blocks most cross-site POSTs.

**Unverified:** production cookie flags.

**Fix:** Confirm cookies are `SameSite=Lax` (or Strict) and `Secure`. Add CSRF tokens if any cookie is `SameSite=None`.

---

### S17 — Low — Copilot HTML injection surface

**Verified.** `components/shell/Overlays.tsx` line 91 uses `dangerouslySetInnerHTML` for Copilot answers. `copAnswer` in `crm-engine.js` lines 660–678 generally `esc()`s CRM fields. `nextAction` escapes the contact name (line 357). Residual XSS if a future answer interpolates raw merchant text.

**Fix:** Keep escaping mandatory; prefer structured React instead of HTML strings.

---

### S18 — Low — `exceljs` / `unzipper` Zip Slip (npm audit)

**Verified.** `npm audit`: 2 high + 1 moderate, all through direct dependency `exceljs@^4.4.0` → `unzipper` (GHSA-2756-j7rr-9464, CVSS 8.1) and `uuid` (GHSA-w5hq-g745-h8pq). `lib/google/fileTypes.ts` lines 41–44 load attacker-controlled `.xlsx` with ExcelJS when documents are read.

**Impact:** A crafted spreadsheet could write files outside the intended directory if unzipper extracts to disk. Exploitability on this host is **unverified** (ExcelJS may keep extraction in memory).

**Fix:** Replace ExcelJS with a maintained parser, or isolate parsing. Do not `npm audit fix --force` to `exceljs@1.7.0` (breaking downgrade). Track upstream fixes.

---

### S19 — Informational — Controls that are in good shape

- No production API secrets found in the repo (search for key patterns). `.env*` is gitignored except `.env.example`.
- Google/social tokens encrypted with AES-256-GCM; 32-byte key required.
- Deal documents served only via signed URLs after `getUser` (`app/api/blob/[...path]/route.ts`).
- Outbound webhook sender blocks non-HTTPS and private IPs (`app/api/webhooks/send/route.ts`). Residual DNS-rebinding TOCTOU remains.
- Jotform file download allowlists `jotform.com/uploads/` (`lib/jotform/api.ts`). Residual: `redirect: 'follow'`.
- `DEV_NO_AUTH` is ignored in production builds (`lib/devNoAuth.ts`).
- Sheets Drive webhook checks channel id + token stored in the DB (`app/api/webhooks/sheets/route.ts`).
- RLS enabled on core tables; anon revoked in the original security migration.
- Storage bucket MIME and size limits exist for deal documents and social media.

---

## 3. Correctness bugs

### C1 — High — React task delete never persists

**Verified.** `save()` is what writes to Supabase (`crm-engine.js` line 47). `render()` only notifies React (lines 198–203). `rerender()` calls `save()`.

`components/pages/TasksPage.tsx` lines 55–67 and `components/pages/HomePage.tsx` lines 62–63 mutate `S.tasks` and call `crm.render()` only.

**Impact:** Deleted tasks reappear after reload. A later unrelated save may persist the delete, or a reload may restore the tasks. These buttons are plain `onClick`, so `AccessGate` (which keys off `data-act`) does not hide them from read-only roles. RLS may still reject the eventual write.

**Fix:** Call `save()` or `rerender()`. Gate the buttons with `isGlobal` / `canWrite` to match the engine’s `del-task` action.

---

### C2 — High — Funnel stage links ignore `?stage=`

**Verified.** `DealsPage.tsx` line 172 links to `/deals?stage=${s.id}`. `stageF` is `useState('')` (line 44) and never reads `searchParams`. `app/(crm)/deals/page.tsx` only forwards `mode` and `product`.

**Impact:** Clicking a funnel bar opens the unfiltered deal list.

**Fix:** Initialize and sync `stageF` from `sp.get('stage')`.

---

### C3 — High — Nurture `send_enabled` is recorded and never enforced

**Verified.** Comment at `lib/nurture/engine.ts` line 22: “nothing sent unless send_enabled is on.” `pass()` sets `out.sendEnabled` (line 441) and then always `out.send = await sendDue(...)` (line 461). `sendDue` (lines 262–268) selects `status = 'active'` rows that are due. The only other references are the settings UI/API (`app/api/nurture/route.ts` lines 86, 111, 135).

The in-process worker (`lib/nurture/worker.ts`) and the hourly cron both call `tick()`. On Railway, `instrumentation.ts` starts the worker because `VERCEL` is unset.

**Impact:** Turning “Send” off in settings does not stop merchant email. Duplicate runners increase race pressure; `sending_step` reduces double-send but recovery sets `next_send_at` to `null` (`lib/jobs/recover.ts` lines 72–74), which can stall a sequence until something else reschedules it.

**Fix:** Skip `sendDue` unless `send_enabled` is true. Run a single scheduler. After recovery-as-sent, compute the real next send time.

---

### C4 — High — Client snapshot can overwrite server updates

**Verified.** `persist()` (`lib/crm/sync.ts` lines 421–425) writes the browser’s current `S`. There is no `updated_at` check. `LiveRefresh.tsx` only counts deals with `created_at` after page load (line 23). Gmail stage/status changes do not raise the banner. `DataBoot.tsx` line 109 dispatches `crm-saved`, and `LiveRefresh` never listens.

**Impact:** An open tab can write stale submissions, stages, or offers over a Gmail or sheet sync. Two teammates can clobber each other.

**Fix:** Per-row versioning, or stop the browser from writing tables owned by automations. Refresh when `updated_at` changes, not only when a deal is created.

---

### C5 — High — Browser boot still mutates live deals

**Verified.** `crm-engine.js` lines 1303–1319 run a long `setupFlags.*` block on every engine start (stage corrections, duplicate merges, lender activation, workflow disable, contact patches) and then `save()`. Flags live in workspace state, so the first session after a flag is introduced rewrites production rows from the browser.

**Impact:** Hard to audit, easy to re-fire if flags are lost, and it runs in whoever’s browser loads the CRM first.

**Fix:** Move remaining fixes to migrations. Make the engine boot read-only.

---

### C6 — Medium — Commission rounding disagrees with the database

**Verified.** Client: `lib/crm/calc.ts` line 208 `Math.round((amount * points) / 100)` (whole dollars). Database: `20261217000038_multiple_fundings.sql` lines 22–24 `round(amount * points / 100, 2)`. The migration comment says whole-dollar rounding was the old bug (`$812.50` showed as `$813`).

**Impact:** Estimates on Deals/Home/Copilot can disagree with Commissions and stored `fundings.commission`. Example: `10001 * 3.3 / 100` → client `330`, DB `330.03`.

**Fix:** Use cent rounding in `calc.commission`, or always display the DB generated column after funding.

---

### C7 — Medium — “Today” and “this month” use the browser timezone

**Verified.** `startDay` / `monthStart` (`lib/crm/calc.ts` lines 33–35) use local midnight. Home “New today” and “Funded this month” (`HomePage.tsx` lines 38–42) and Deals “Created today” (`DealsPage.tsx` line 68) use those helpers. Date pickers on Deals use `America/New_York` (`dayNY`, lines 18–28). Funding dates in SQL also use New York.

**Impact:** A user outside Eastern Time sees a different “today” than the date filters and the Funding Book.

**Fix:** Compute start-of-day and start-of-month in `America/New_York` everywhere the brokerage day matters.

---

### C8 — Medium — Stage lists are inconsistent across seed, engine, and board

**Verified.**

| Source | Stages |
|---|---|
| `private.seed_workspace` (`20261212000002_crm_tables.sql` 543–549) | Original 12; no ONA/NAP/KIF/RNW |
| Later migrations | Add ONA, NAP, KIF, RNW to **existing** workspaces |
| `DEF_STAGES` (`crm-engine.js` line 43) | Includes ONA; missing NAP, KIF, RNW |
| Board filter (`crm-engine.js` line 261) | Lost stages hidden except ONA |

**Impact:** A new workspace misses stages the automations and accounting rules (`FND`/`RNW`) expect. NAP/KIF deals can disappear from the board unless they are the current column.

**Fix:** Update `seed_workspace` and `DEF_STAGES`. Show all lost stages on the board or give them a dedicated archive view.

---

### C9 — Medium — VAPI webhook cannot be reached; SMS “Send” does not send

**Verified.** VAPI webhook is session-gated (S4). Deal Exchange copy says “Delivery needs a phone and SMS provider wired up to this CRM” (`crm-engine.js` line 643). Copilot “Add to Exchange” only appends a local message.

**Impact:** Call outcomes are not written back from VAPI. Users can believe an SMS was delivered.

**Fix:** Authenticate and process the VAPI webhook into `call_history`. Label Exchange as a log until an SMS provider exists.

---

### C10 — Medium — `submission-out` is a public 410 with no auth

**Verified.** `app/api/google/sheets/submission-out/route.ts` returns 410 with no session check. Proxy still requires login for `/api/*` unless the path is public, so unsigned callers get 401 first. Signed-in callers learn the feature is off.

**Fix:** Require `ownerContext` or remove the route.

---

### C11 — Low — Dead UI state

**Verified.** `DataBoot` `waiting` banner is never entered (`phase` is never set to `'waiting'`). `GmailAutoSync.tsx` keeps `busy = false`, `fresh = []`, and a `{false && …}` popup. `lib/crm/store.ts` still describes localStorage. Catch-all `REACT_PAGES` lists only 7 slugs (`app/(crm)/[...slug]/page.tsx` line 10) even though most pages now have their own `page.tsx`.

**Fix:** Delete dead branches and update comments so the next change is not based on the UI-only architecture.

---

## 4. Data integrity

### D1 — High — `seed_workspace` was never updated for later stages

See C8. New workspaces created after the stage migrations still get the original 12 stages unless a later migration is written.

**Fix:** Replace `private.seed_workspace` with the full current stage list and positions.

---

### D2 — High — No unique `(deal_id, lender_id)` on submissions

**Verified.** `submissions` (`20261212000002_crm_tables.sql` lines 217–228) unique only by later `code`. Gmail/sheet processors often assume one line per lender.

**Impact:** Duplicate lender rows; status updates can hit the wrong line.

**Fix:** Unique index on `(deal_id, lender_id)` or a partial unique index for open submissions.

---

### D3 — Medium — Dialer tables lack `ON DELETE CASCADE`

**Verified.** `20261222100000_dialer.sql` lines 6–8: `workspace_id uuid NOT NULL REFERENCES workspaces(id)` with no cascade. RLS policy `ws_dialer_sessions` is membership-wide `FOR ALL` (lines 76–78).

**Impact:** Workspace delete can fail. Any member who can write dialer rows can change every session in the workspace.

**Fix:** Add `ON DELETE CASCADE`. Align policies with deal ownership / access helpers.

---

### D4 — Medium — Client validation is thin; `extra` JSON is a catch-all

**Verified.** `sync.ts` maps unknown fields into `extra`. Offer rows use `num(o.amount) ?? 0` (line 270). Deal stage falls back to `'NEW'`. Check constraints live mainly in Postgres; a bad client write fails at upsert and surfaces as “Not saved”.

**Impact:** Invalid money/stage values can block a whole save batch. Unlinked submissions/offers sit in `extra` and disappear from relational queries.

**Fix:** Validate before persist. Surface per-row errors. Add a repair job for unlinked children.

---

### D5 — Medium — Activity/audit codes are content hashes

**Verified.** `activityCodes` (`sync.ts` lines 37–43) hashes `t|type|by|text`. `insertOnly` + `keepRemoved` means edits become new rows. Empty keys are skipped after a past incident that grew 6 tasks to 216,000 rows (comment lines 334–335).

**Impact:** Edited history duplicates. Safer than silent overwrite, but the timeline can grow without bound.

**Fix:** Stable activity ids assigned at creation.

---

### D6 — Medium — Permissions bootstrap is environment-specific

**Verified.** `20261223000044_permissions.sql` lines 18–29 hardcode staff emails and abort if no Global Admin exists.

**Impact:** Fresh databases or renamed mailboxes fail the migration. Role assignment is not portable.

**Fix:** Promote existing `role = 'owner'` rows, or take emails from a config table.

---

### D7 — Medium — First-visit import is not owner-only in the client

**Verified.** `DataBoot.tsx` lines 50–52: “anyone may be the first to log in.” `/api/seed` still requires `role === 'owner'` (`app/api/seed/route.ts` lines 27–28). A non-owner first visitor can start `importAll` with empty seed data.

**Impact:** A new workspace can be marked initialized with incomplete starting records.

**Fix:** Only the owner (or Global Admin) may run first-visit import. Keep the waiting state for everyone else.

---

### D8 — Low — Cascade and backup notes

Workspace deletes cascade through most CRM tables. `backup.fundings_20261217b` is a snapshot table with RLS enabled. Daily backups write JSON to the private `backups` bucket (`lib/backup.ts`, `20261215000029`). Prospects tables are listed in `PROSPECTS_TABLES` but `BACKUP_TABLES` is only `CRM_TABLES` (`lib/backup.ts` lines 6–13) — the dialer database is **not** in the daily CRM backup.

**Fix:** Back up the prospects project separately, or document that it is excluded.

---

## 5. Integrations and background jobs

### J1 — Critical / High — Cron topology (see S2)

Hourly route (`app/api/cron/hourly/route.ts`) runs sheet watch, sheets, Gmail, Jotform, Funding Book, stip follow-up, automations, email workflows, daily backup, and nurture inside a 5-minute budget. Daily renews the Gmail watch. Social runs every 5 minutes. Daily and hourly both call `dailyBackup`.

**Fix:** One scheduler, Railway URL, secret, and a shorter hourly job that only catch-up work the webhooks missed.

---

### J2 — High — Dual nurture runners on Railway

**Verified.** `instrumentation.ts` starts `startNurtureWorker()` when `NEXT_RUNTIME === 'nodejs'` and `VERCEL` is unset. Railway does not set `VERCEL`. The 15-minute cron also calls `tick()`. The worker comment says sending happens “when switched on”; the engine does not enforce that (C3).

**Fix:** Pick one runner. Keep the `sending_step` claim.

---

### J3 — High — Gmail watch / Pub/Sub (see S5)

Token refresh happens on each `workspaceToken` / `accessToken` call (`lib/google/server.ts` lines 90–118). Decrypt failure asks the owner to reconnect. Watch renewal is on the daily cron. Cursor `job_cursor_gmail` advances even when some items fail (`lib/google/background.ts`); failed items stay on `job_items` if the queue is healthy.

**Unverified:** live watch expiry and Pub/Sub subscription.

---

### J4 — Medium — Jotform always writes to the first workspace (see S9)

Webhook processing fetches the submission from the Jotform API (good: body is not trusted) after the secret check.

---

### J5 — Medium — Sheet watch default host is Railway; SQL timers still say Vercel

**Verified.** `lib/google/background.ts` line 117 defaults `APP_URL` to `https://allstatefundpros.up.railway.app`. Migrations still register Vercel URLs.

**Impact:** Drive watches and pg_cron can target different hosts.

**Fix:** Set `APP_URL` on Railway. Rewrite timers to that host.

---

### J6 — Medium — Job queue is service-role only

**Verified.** `lib/jobs/queue.ts` needs `SUPABASE_SERVICE_ROLE_KEY`. `/api/jobs` is owner-only. Claim/lock/retry design is sound (10-minute lock, backoff). If the service key is missing, the jobs API returns 503 and the Gmail badge cannot show progress.

---

### J7 — Medium — README Gmail claims are outdated

**Verified.** README says Gmail is read-only and never sends. Code requests `gmail.compose`, creates drafts, and can send when `mail_direct` is on (`lib/google/outbox.ts`, `send-test` route). Nurture and workflows send through Gmail.

**Fix:** Document the real scopes and the direct-send switch.

---

### J8 — Low — Weekend nurture skip does not move `next_send_at`

**Verified.** `sendDue` skips weekend statement/stage sends (`engine.ts` lines 278–279, 290) and leaves the row due, so every tick re-reads the same rows until Monday.

**Fix:** Push `next_send_at` to Monday morning New York time.

---

### J9 — Low — Follow-up-later uses `T14:00:00Z`

**Verified.** `engine.ts` line 411. That is 9:00 or 10:00 in New York depending on DST, not a chosen local hour.

**Fix:** Interpret the date in `America/New_York`.

---

## 6. Performance

### P1 — High — Full workspace hydrate on every login

**Verified.** `load()` (`sync.ts` lines 80–113) reads ~26 tables with `select('*')`, 1,000-row pages, pool of 4. The comment says 26 parallel reads spiked the free database. Owners download the whole workspace into memory. UI pagers slice that array (`DealsPage`, `LeadsPage`). Dialer is the exception: it paginates on the server.

`DataBoot` shows **“Loading your CRM data…”** until this finishes, then loads `/legacy/crm-engine.js` (303 KB) and `table-labels.js`.

**Impact:** Slow first paint as deals, activities, and audit grow. Memory pressure on phones.

**Fix:** Load list pages from paginated APIs. Keep the engine snapshot for the open deal only. Add indexes already started in `20261216000034` where query plans still seq-scan.

---

### P2 — Medium — Heavy static PDF assets

**Verified.** `public/legacy/pdf.js` ~369 KB, `pdf.worker.js` ~1.1 MB. Loaded on demand for document view. Worker is a large unminified-looking webpack bundle checked into git.

**Fix:** Depend on `pdfjs-dist` and load the worker from the package.

---

### P3 — Medium — Polling

**Verified.** `LiveRefresh` every 60 s (count of new deals). `GmailAutoSync` every 2 min for owners (`/api/jobs`). Notifications also poll (Topbar / overlays — **unverified** exact interval in this pass beyond the dual engine + `/api/notifications` design). Each open owner tab hits jobs.

**Fix:** Use Supabase Realtime for deals/notifications, or a single shared poller.

---

### P4 — Medium — Gmail sync loads up to 20,000 deal and lead emails

**Verified.** `lib/google/gmail.ts` lines 27–30.

**Fix:** Index `(workspace_id, contact_email)` and match in SQL.

---

### P5 — Low — `NEXT_PUBLIC_BUILD` uses `Date.now()` when `VERCEL_GIT_COMMIT_SHA` is missing

**Verified.** `next.config.ts` line 7. On Railway every server restart can change the engine query string, which is good for cache busting and bad for CDN reuse.

**Fix:** Use the Railway git SHA or the package version.

---

## 7. Build, test, and deploy health

### B1 — High — Unit tests fail

**Verified** by `npm test` on this commit:

1. `tests/calc.test.ts` — `grab('const docsFor=p=>', ':b};')` throws `end not found`. The engine now has `docsForBase` and `const docsFor=p=>docsForBase(p);` (lines 39–40). The whole calc-parity suite does not run.
2. `tests/sections_offers.test.ts` line 49 — expects `res.merged === true`, got `undefined`. Offer-merge behavior is unguarded.

27 other tests passed (crypto, mapping, nurture templates, social publish, statement schedule, status regression).

`tests/integration/*.mts` are not part of `npm test` and need live credentials.

**Fix:** Update the grab markers and the offer mock to match current `saveOffer`. Run tests in CI.

---

### B2 — Medium — No lint, no CI, stale README, split deploy config

**Verified.**

- No ESLint config, no `lint` script. `tsc --noEmit` passed; `next build` passed.
- No `.github/workflows`.
- `README.md` still describes Phase 1 UI, localStorage, and “Going live on Vercel (not done yet).”
- `vercel.json` cron: `/api/cron/daily` at 10:00 UTC.
- Live traffic is Railway. Commits mention Railway build fixes (`3b67276`, `40ec1e7`).
- `package.json` `start` pins port 3000. Railway usually expects `PORT`. **Unverified** whether the Railway service sets port 3000 explicitly.
- `npm run extract` expects `../funding-crm/index.html`, which is outside this repo.

**Fix:** Add CI. Document Railway env vars and start command. Point health checks at `/login`.

---

### B3 — Medium — Widespread `any` and missing generated types for newer tables

**Verified.** Many files start with `eslint-disable @typescript-eslint/no-explicit-any`. `lib/supabase/database.types.ts` lags newer tables (`email_suggestions` is cast in the suggestions route).

**Fix:** Regenerate types after migrations. Turn on lint in CI even if the first pass is warnings-only.

---

### B4 — Low — Typecheck and production build are healthy

**Verified.** `tsc --noEmit` exit 0. `next build` compiled, typechecked, and generated 99 routes, including Proxy.

---

## 8. UX and feature gaps (from code and live public pages)

### U1 — High — Signup copy promises invite-only access

Live `/signup` and `signup/page.tsx` line 42 say agents join from an invite. The database auto-joins (S1). `/no-access` still says “Waiting for an invite,” which most new accounts will never see.

---

### U2 — Medium — Leads have no timeline

README already notes this. Search hits for leads go to `/leads`, not a lead record (`crm-engine.js` `searchResults`, line 1297). Lead activity can exist server-side and still not show.

---

### U3 — Medium — Search is capped and shallow

Engine search returns at most 8 deals/leads/lenders. Contacts, tasks, and notes are omitted. Deal search does not include contact email/phone.

---

### U4 — Medium — Copilot is rule-based, not Claude

Top-bar Copilot calls `copAnswer` against in-memory `S`. Claude is a separate “Process with AI” / suggestions path. The overlay subtitle says “answers come from your CRM records,” which is accurate, but the product name “Copilot” plus the AI buttons is easy to confuse.

---

### U5 — Medium — Merchant upload / lender decision links require a CRM login

`/up-…`, `/lend-…`, `/doc-…` sit under the CRM layout. Unsigned users are redirected to login. `UploadLinkPage` labels itself “Merchant view (preview).” Merchants cannot use these links as public upload pages.

---

### U6 — Medium — Google and Permissions are hardcoded to two mailboxes

Even a Global Admin who is not `info@` or `christine@` cannot open Google connect or Permissions. Maryam is `admin` in the permissions seed, so she cannot connect Google. That may be intentional; it is also a bus-factor risk.

---

### U7 — Medium — Notifications are dual-sourced

Engine-computed notifications (`notifRead` in workspace state) and `/api/notifications` rows. Mark-all must clear both. Easy to show duplicates or miss @mention alerts.

---

### U8 — Medium — AccessGate does not cover React buttons

CSS/`data-act` gating misses Tasks/Home delete buttons (C1). Viewers may see controls the database will later reject.

---

### U9 — Low — Auth theme ignores the CRM theme key

`AuthCard` still reads `fundingcrm.v1`; the app now stores theme in `fundingcrm.theme` (`sync.ts` `THEME_KEY`).

---

### U10 — Low — Mobile board drag

Board drag-and-drop uses HTML5 drag on engine markup. Touch support is typically weak. **Unverified** on a device in this audit.

---

### U11 — Low — Changes page depends on GitHub rate limits

`ChangesPage.tsx` talks to GitHub from the browser. Unauthenticated GitHub rate limits will empty the changelog.

---

## 9. What is in good shape

- Production build and TypeScript check pass.
- Unsigned users cannot open `/deals` or `/api/notifications` on the live host.
- Login `?next=` is constrained to relative paths.
- Session refresh uses `getClaims()`, not an unverified cookie parse.
- RLS plus the 7-role model is a real second lock behind the UI.
- Google refresh tokens are encrypted at rest.
- Job queue has locking, retries, and a failed-item list.
- Social publish marks “sending” before the network call to avoid double posts.
- Deal document bucket is private; blob route checks the session and uses signed URLs.
- Outbound webhook SSRF protections are deliberate and mostly complete.

---

## 10. Unverified items (need production access)

These were not confirmed against the live Supabase project or a signed-in Railway session:

1. Whether `CRON_SECRET` is set on Railway.
2. Current `cron.job` names, schedules, and target URLs.
3. Current `private.grant_membership` body.
4. Whether `nurture_settings.send_enabled` is true in production.
5. Whether `mail_direct` is on.
6. Cookie `SameSite` / `Secure` flags.
7. Whether `APP_URL` is set.
8. Railway start command and `PORT`.
9. GitHub repository visibility (PII in `crm-engine.js` is worse if the repo is public).
10. Signed-in UX: Copilot, Gmail badge, deals board, dialer, permissions.
11. Whether ExcelJS Zip Slip can write files on this host.
12. Live RLS: a rep session was not used to confirm deal isolation.

---

## 11. Recommended fix order (engineering)

1. Invite-only membership + review current members.  
2. Honor `send_enabled`; single nurture runner.  
3. Fail-closed cron + Railway timer URLs + Bearer secret.  
4. Lock dialer prospects DB and VAPI.  
5. Persist task deletes; stop stale client overwrites.  
6. Pub/Sub JWT; Jotform secret header.  
7. Repair tests; add CI.  
8. Cent-accurate commission; New York “today”.  
9. Update seed stages, README, `.env.example`.  
10. Paginate the boot load path; strip PII from the public engine.

---

*End of audit. No application files were modified. This document is the only added artifact.*
