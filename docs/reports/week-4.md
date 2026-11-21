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
| this commit | **A real Premium test account for the staging browser run.** `npm run e2e:account` (`server/auth/test-account.mjs`) makes or finds `e2e-premium@praxis-test.example`, gives it Premium and the current account consents (as a real sign-up records them), and starts a 30-day session. It prints `E2E_SESSION`, `E2E_ACCOUNT_ID` and `E2E_ACCOUNT_EMAIL`. It refuses any `APP_ORIGIN` that isn't local or doesn't name staging, so it never makes accounts on production.<br>**The browser run** (`e2e/scenarios.mjs`): with `REAL_SIGN_IN=1` and those values set, the scenarios that start as a Premium customer run as that real account (its session cookie, and the device's record of it) instead of being skipped. TRY7 (the camera) does too. The scenarios that press the preview's own sign-in buttons are still skipped. ISO2 is now marked `previewSignIn`: it signs out, which on a real account would end the shared session for every run after it, and it checks the preview's own Premium record.<br>**The staging workflow** passes the secrets `E2E_SESSION` and `E2E_ACCOUNT_ID` when they are set. Without them it behaves as before |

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
