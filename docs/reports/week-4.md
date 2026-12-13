# Week 4 report (from 21 Nov 2026)

A running log, one section per phase, in the same form as `week-3.md`: what was done, each check with pass or fail and its evidence, and what is still open.

There is no written Week 4 brief. The plan was agreed in chat on 2026-11-21. Work runs in the order where nothing waits on someone else:

1. fal.ai virtual try-on, test-only on staging. This waits for a spend cap and a privacy check of the photo wording, so it is built switched off and tested against a stand-in.
2. Premium on the server, and a real Premium test account for the staging browser run.
3. Tidy-ups: npm audit warnings, DMARC for trypraxis.ai, and the production freeze.
4. Browser tests and this report.

Order: 2, 3, 1, 4. Retailers, opening the catalogue, the deletion retention number and Stripe stay on hold (Tarek and legal).

## Phase 2: Premium on the server

### What was done

| Commit | What it changes |
|---|---|
| `8587ab1` | **Premium is the server's** (`users.premium`) for a real account (`AUTH_MODE` "magic-link").<br>• `POST /api/account/premium { plan: "preview" }` gives it to the signed-in account. `PREMIUM_GRANT` says how: `preview` (the default) gives it at no charge, as the page's payment preview says, and `off` refuses with 403. A payment provider replaces `preview` once there is one.<br>• Sign-in (`/api/auth/verify`) and `/api/auth/me` return `premium`. The page reads it on sign-in and on every page load, so Premium given on one device shows on the others, and Premium taken away on the server goes away on the device.<br>• A real account's device never gives itself Premium. The Premium step waits for the server. If the server refuses or can't be reached, the step says "Premium couldn't be started just now. Nothing was charged" and lets the visitor try again.<br>• The preview (`AUTH_MODE` "preview") is unchanged: Premium is still kept in localStorage per account |
| `573ded4` | **A real Premium test account for the staging browser run.** `npm run e2e:account` (`server/auth/test-account.mjs`) makes or finds `e2e-premium@praxis-test.example`, gives it Premium and the current account consents (as a real sign-up records them), and starts a 30-day session. It prints `E2E_SESSION`, `E2E_ACCOUNT_ID` and `E2E_ACCOUNT_EMAIL`. It refuses any `APP_ORIGIN` that isn't local or doesn't name staging, so it never makes accounts on production.<br>**The browser run** (`e2e/scenarios.mjs`): with `REAL_SIGN_IN=1` and those values set, the scenarios that start as a Premium customer run as that real account (its session cookie, and the device's record of it) instead of being skipped. TRY7 (the camera) does too. The scenarios that press the preview's own sign-in buttons are still skipped. ISO2 is now marked `previewSignIn`: it signs out, which on a real account would end the shared session for every run after it, and it checks the preview's own Premium record.<br>**The staging workflow** passes the secrets `E2E_SESSION` and `E2E_ACCOUNT_ID` when they are set. Without them it behaves as before |

### Checks

| Check | Result | Evidence |
|---|---|---|
| Typecheck and unit tests | pass | `tsc`; vitest 397 passed, 12 skipped (search quality, which is opt-in) |
| Premium over HTTP | pass | `auth.test.ts`, new: a new account starts without Premium. The request is refused when signed out (401), when it comes from another site (403), and for any plan but `preview` (400), and each refusal changes nothing. Once given, `/me`, a second device's sign-in and the data download all show it. With `PREMIUM_GRANT=off` the request gets 403 |
| The test account | pass | `test-account.test.ts`, new: only local and staging addresses are allowed (production, `trypraxis.ai` and look-alikes are refused). The session signs in with Premium and the current consents. Making it again keeps one account |
| Browser run with real sign-in and the test account, locally | pass on the staging suites | Gateway on :4190 with `AUTH_PROVIDER=magic-link`, build with `VITE_AUTH=magic-link`, `REAL_SIGN_IN=1` and the test account. The suites the staging workflow runs (1–6, 8–11, 13, 15) give **197 of 197 runs passed and 7 skipped**. Week 3's staging run gave 153 passed and 51 skipped, so 44 of the 51 now run and pass. Suite 4 (See it on me) runs 17 of 17, up from 1, and suite 5 (Style DNA) runs 10 of 15, up from none |
| The 7 still skipped | expected | ISO2 (×2), P3-5a (×2), P3-5c, P4-6f, P3-9c: each presses the preview's Apple, Google or email buttons, or signs out. `e2e/signin-magic-link.mjs` covers real sign-in |
| Suites 7 and 12 in the same local run | not a regression | 9 and 3 runs fail. Suite 7 tests the sign-in preview and suite 12 needs a server the run starts itself, so the staging workflow leaves both out on purpose. Their failures are the preview buttons and `fetch failed` |

### Open

- **Staging needs the account and two secrets.** Someone with staging's `DATABASE_URL` runs `APP_ORIGIN=https://gateway-staging-e38e108b.up.railway.app DATABASE_URL=<staging> npm run e2e:account` and sets `E2E_SESSION` and `E2E_ACCOUNT_ID` as repository secrets. The staging run can then be started by hand. This writes one test account to staging's database and costs nothing, but it touches staging, so it waits for Sami's go-ahead.
- `PREMIUM_GRANT` is unset on staging, so it is `preview` there, which matches the page. Set `PREMIUM_GRANT=off` on any server where Premium must not be given away.

## Phase 3: tidy-ups

### What was done

| Commit | What it changes |
|---|---|
| `16134aa` | `npm audit fix`: the 5 warnings that needed no major upgrade are gone (source-map-js among them). 16 became 11 |
| `ba4a059` | **sharp 0.35.5** (high). sharp processes photos and pictures on the server. This clears the libvips, libheif and librsvg advisories |
| `e9096c1` | **react-router 7.18.6** (moderate: an open redirect through a backslash in links, and a constructor injection in server rendering, which the app doesn't use). React Router 7 resolves `""` inside a splat route (`/*`) to the whole current address, so the app's base address (`useResolvedPath("")` in `src/a/lib/journey.tsx`) doubled every link (`/moment/venue/moment/time`). The base is now the address minus the part the `/*` route matched, which reads the same on 6 and 7 |

### Checks

| Check | Result | Evidence |
|---|---|---|
| Unit tests and build after each step | pass | vitest 404 passed, `tsc`, `vite build` |
| sharp 0.35.5 | pass | It encodes and resizes a picture (libvips 8.18.7). The outfit-picture tests use it |
| React Router 7 before the fix | fail, as found | Full local browser run: 73 of 247 runs passed. Suite 2 gave 0 of 16 on 7 and 16 of 16 on 6, with the same build settings. A probe showed the doubled address |
| React Router 7 after the fix | pass | Full local browser run: **246 of 247 runs, 2423 of 2424 checks**. Two kinds of test timing came up and were fixed in the tests, not the app. (1) React Router 7 draws the new screen about 11 ms after the address changes (it renders route changes as a transition), and checks made the instant the address changed saw the last screen. The run's `waitForURL` now also waits for the page to draw (`settles` in `e2e/scenarios.mjs`). (2) P5-14h read the picture mid-crossfade. It now waits for the look to settle and still requires the library photograph. Suite 14 then passed 11 of 11, three times. The same scenarios on React Router 6 passed 16 of 16, so none of this was an app fault beyond the base address |

### Left, on purpose

- **8 warnings remain, none in what customers get.** vite 5 → 8 with esbuild (build tool), vitest 3 → 5 with tinypool and @vitest/mocker (test runner; tinypool's 2 critical warnings are here), and node-pg-migrate with glob and minimatch (migrations, run by us). Each needs a major upgrade of a build or test tool. They run only on our machines and in CI, on our own code. Recommended as their own piece of work, with a full browser run, rather than squeezed in here.
- **DMARC for trypraxis.ai** is still missing: `dig TXT _dmarc.trypraxis.ai` gives nothing. SPF and DKIM for sending are in place (`send.trypraxis.ai`, `resend._domainkey`). The DNS is in Tarek's Cloudflare, so he adds it: a TXT record named `_dmarc` with the value `v=DMARC1; p=none; rua=mailto:<an inbox for reports>`. Start with `p=none` to see reports, then `quarantine`.
- **The production freeze** (a failed production deploy on every merge to `main`) is stopped by disconnecting the repository from the production service in Railway's dashboard. That is production, so it is Tarek's.

## Phase 1: fal.ai try-on, built and switched off

### What was done

| Commit | What it changes |
|---|---|
| `4cad728` | **`server/providers/fal-tryon.mjs`**: FASHN try-on on fal.ai (`fal-ai/fashn/tryon/v1.6`, $0.075 a picture by fal's model page on 2026-11-21). It puts the look's outermost top on the customer's photo, then its trousers on that picture, so a look costs at most $0.15. The pieces' pictures are crops of Praxis's own library photographs, found by the piece's id on the server, never taken from what the browser sends. A look with no top or trousers that the server can picture is refused before anything is paid. `sync_mode` is on: by fal's docs the picture comes back in the answer and stays out of fal's request history. The page never gets a fal address.<br>**Locks in `server/tryon.mjs`**, for any try-on that costs money, in this order: `ALLOW_BILLABLE_IMAGES=true`; a signed-in account (401 otherwise); Premium on the server (403 otherwise); a budget, `TRYON_BUDGET_USD` in all and `TRYON_DAILY_USD` a day, **both 0 when unset**; and `TRYON_ACCOUNT_DAILY_CAP` try-ons per account a day (default 5). The most a request can cost is set aside before it runs, so two at once can't pass the budget. What was paid is counted after, and the most it could have cost is counted when a call is cut off. The spend is kept on disk and shown under `tryOn` in `/api/health`.<br>The page's try-on call now sends the session cookie |

### Checks

| Check | Result | Evidence |
|---|---|---|
| Against a stand-in fal | pass | `fal-tryon.test.ts`, 7 tests. It puts on the jacket (not the shirt under it) and then the trousers. The second call is made on the first picture. The key goes in the header on the server, `sync_mode` is on, and the cost is $0.15. A failed call still counts what it may have cost. With no key, or with pieces from the browser, nothing is called. An answer with a link instead of the picture is refused |
| The budget | pass | It is nothing until set. Two requests held at once stop a third that would pass the total. There is a daily ceiling and a per-account ceiling |
| The locks over the real route, with Postgres | pass | Billable off → disabled; guest → 401; signed in without Premium → 403; Premium with no budget → disabled (`budget_spent`) and fal never called; with a budget → the picture, $0.15 counted, and no cost field sent to the page |
| fal itself | not run | Nothing was sent to fal and nothing was spent |

### Before it can be switched on (Sami)

1. **A spend cap**: `TRYON_BUDGET_USD` (total) and `TRYON_DAILY_USD` (a day). Until set, it refuses every request.
2. **The photo wording** (`TRY_ON_SERVER` in `src/core/images.ts`). It says the photo goes "to the try-on service that makes the picture" and is deleted "within a day at most". fal's model page says nothing on how long fal or FASHN keep inputs. The output is served from `cdn.fashn.ai` when `sync_mode` is off. The retention needs confirming with fal (or naming fal and FASHN in the wording) before a real photo is sent. The wording was already marked for legal review.
3. **Confirm the address and key header** against fal's API docs: `https://fal.run/fal-ai/fashn/tryon/v1.6` with `Authorization: Key <FAL_KEY>`. The model page shows only the JavaScript client.
4. On staging: `TRYON_PROVIDER=fal-tryon`, `FAL_KEY`, `ALLOW_BILLABLE_IMAGES=true`, the budget, and a page built with `VITE_TRYON_ADAPTER=http` and `VITE_ALLOW_BILLABLE_IMAGES=true`. Today it works only for looks made of Praxis's library pieces. Store pieces need their photo found by id on the server first.

### The first real try-on (2026-11-30, local, cap $3 in all and $1 a day set by Sami)

**It failed: no picture.** One request, not retried. The photo was the AI-generated man from `home/work-960.webp` (Gemini, `CREDITS.md`), the look `date_sharper_01`, so no customer photo was sent. The piece pictures sent were crops of Praxis's library photographs.

| What | Result | Evidence |
|---|---|---|
| Rehearsal against a stand-in fal, over HTTP with Postgres and the Premium test account | pass | Two calls, 18.3 s, $0.15 counted |
| The address and the key header | confirmed | fal's record of the call: `fal-ai/fashn/tryon/v1.6`, status 200 |
| The real try-on | **fail**, 504 `provider_timeout` at 40.0 s | By fal's record the first call (the jacket) waited 25.0 s before it started, ran 14.9 s and succeeded at 17:29:44.04 UTC, 1.3 s after the server gave up (17:29:42.74) |
| The second call (the trousers) | never sent | fal's count for the model: 1 request, 1 success |
| Spend | $0.15 counted against the cap | One picture was made, $0.075 at list price. The charge itself isn't confirmed: this key can't read fal's usage |

Found:
- **`PROVIDER_TIMEOUT_MS` (40 s) is too short for two calls in a row.** Both calls share it. At 14.9 s each they need about 30 s with no wait, and this call waited 25 s first. One run can't say how usual that wait is.
- **The spend record was in the temp folder locally**, where a clean-up would restart the cap. `VISUALS_DIR` is now `~/.praxis/visuals` in the local `.env`. On staging it needs `VISUALS_DIR` or the volume too.

### The timeout raised, and a second run (2026-11-30)

fal now has its own limit of 120 s on the server (`timeoutMs` in `fal-tryon.mjs`; other providers keep 40 s). The page waits 125 s: its 45 s limit would have cut the try-on off even with the server's raised. The customer's path doesn't retry by itself. The `virtual_try_on` service contract, not on that path today, does retry once, so a paid provider connected there could pay twice.

| What | Result | Evidence |
|---|---|---|
| `fal-tryon.test.ts` with Postgres (a throwaway one; Docker was stuck) | pass | 8 of 8, the account locks included. The new one checks the limits stay in order |
| All unit tests, no database or Redis | 366 passed, 20 skipped | `auth` and `catalogue` can't load without `REDIS_URL`; the same two fail without this change |
| Rehearsal with 25 s a call | pass | 51.1 s; it would have failed at 40 s |
| The real try-on, same photo and look | **a picture**, 25.1 s | By fal's records: jacket 6.0 s wait and 9.0 s work; trousers 0.2 s wait and 6.7 s work |
| Spend so far | $0.30 counted of $3 | Three pictures made, $0.225 at list price |

**The picture has a visible fault.** The blazer, knit, collar and trousers match the look, and the pose and background are kept; the face looks the same by eye. But the jacket's lower front turned into grey flaps while its right edge stayed navy. Likely cause: the trousers step redraws the jacket's hem. Not proven, as the picture between the steps isn't kept. Shoes aren't tried on.

**The size in the answer is wrong**: it says 864 x 1296, a fixed number in `fal-tryon.mjs`; the picture is 540 x 720, the size of the photo sent. Not fixed.

Still open: the jacket's hem, the size, the licence of the library photographs sent to fal (`reference.ts` says to confirm it first), and how long fal and FASHN keep a photo.

## Phase 4: browser tests and this report

| Run | Result | Notes |
|---|---|---|
| Full local run, preview sign-in, on the final code (React Router 7) | 246 of 247 runs, 2423 of 2424 checks | The one failure (P5-14h, read mid-crossfade) was fixed in the test, and suite 14 then passed 11 of 11 three times |
| Real sign-in with the Premium test account (local gateway, `REAL_SIGN_IN=1`) | 197 of 197 runs on the staging suites, 7 skipped | See Phase 2. 44 of Week 3's 51 skipped runs now run and pass |
| Unit tests | 404 passed, 12 skipped | The 12 are the opt-in search-quality checks |
| Against staging | not run | It waits for the test account and its two secrets on staging (Phase 2, Open). That step was blocked from this session as a write to staging; the command is ready for Sami to run |

## Week 4 in short

Done: Premium is kept on the server; there is a real Premium test account for the browser runs; 8 of 16 audit warnings are fixed, including every one in code customers get (sharp, react-router); and fal.ai try-on is built behind five locks, switched off.

Waiting on someone:

| What | Who | Why |
|---|---|---|
| The staging test account and the secrets `E2E_SESSION` and `E2E_ACCOUNT_ID` | Sami | It writes to staging's database. Then the staging browser run can be started by hand |
| The try-on spend cap (`TRYON_BUDGET_USD`, `TRYON_DAILY_USD`) and the photo wording (how long fal and FASHN keep a photo) | Sami (and legal for the wording) | Until both are settled, try-on refuses every paid request |
| DMARC (`_dmarc` TXT) for trypraxis.ai | Tarek | The DNS is in his Cloudflare |
| Disconnecting the repository from the production service | Tarek | It stops the failed production deploy on every merge |
| vite 8, vitest 5 and node-pg-migrate upgrades | next week, if wanted | Build and test tools only; major upgrades |

Still on hold (Tarek and legal): retailers and opening the catalogue, the deletion retention number, and Stripe.
