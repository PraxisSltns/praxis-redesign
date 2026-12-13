# AI engine: today's try-on against the design

This maps the try-on code as it stands on 2026-12-11 (uncommitted, branch `revamp/p1-main-action`)
against `docs/ai-engine.md`. No code was changed to write it.

In short, the page flow, the gateway's locks and budget, the stand-in, and most of the tests can be kept. The
selfie body step is replaced by an avatar the customer approves once and which is stored. The FASHN step
changes order, mode and error handling. Shoes, venue and time of day, and the final check are new. So are
the job runner, the provider config module and the encrypted avatar store.

---

## 1. What exists and what each part becomes

### Page and client

| Part | Today | Becomes | Verdict |
|---|---|---|---|
| `src/a/screens/moment/TryOn.tsx` | One page: explain, consent, capture (full length or selfie), preview with build and height for a selfie, processing, result. Selfie copy says the body is drawn | Two flows. **Avatar**: made once, with photo, height, weight, build, four candidates, "This is me" or a new photo. **Try-on**: no photo step when an approved avatar exists, so he sends the look straight away and sees the job's stages | **Change** (split; the avatar screens are new) |
| `failureCopy` in `TryOn.tsx` | Maps about 8 codes; everything else gets one generic line | Copy keyed by the design's three causes (bad luck, input problem, provider trouble) plus budget, with UK English throughout | **Change** |
| `src/core/tryon.ts` (`tryOnReducer`, `buildTryOnRequest`, `runTryOn`, `TryOnPhoto`) | Request record without the photo, state machine, 125 s or 225 s time limit, retry limit, photo in the tab | Request names `avatarId` instead of carrying a photo; `runTryOn` starts a job and follows its stages (polling or a stream) instead of one long POST; the reducer gains stage states. `TryOnPhoto` moves to the avatar flow | **Change** |
| `src/core/vision.ts` (`TryOnInput`, `imageServices().tryOn`, `guardBillable`, `mockTryOn`) | Adapter registry, billable switch, consent check, mock that answers "disabled" | Keep the registry and billable guard. `TryOnInput` loses `person.ref`, `framing` and `body`; gains `avatarId`. The mock answers job stages | **Change** (small) |
| `src/core/adapters/tryonHttp.ts` | One POST to `/api/tryon` and an answer check | POST to start a job, GET (or SSE) for its stages; keep `readGeneratedImage`-style checking of every answer | **Change** |
| `src/core/adapters/onDevice.ts` | MediaPipe Face Landmarker already loaded from `/models/face_landmarker.task` for face colours | The same loader runs the **selfie check** (one face, face size, head angle, blur, light) | **Keep, extend** |
| `src/shared/body.mjs` | 5 builds and 4 height bands with prompt words | Build classes, height bands mapped to **body template images**, and BMI-based classing from weight (weight never stored). The prompt words move to the provider config or the avatar prompt | **Change** |
| `src/core/images.ts` (`TRY_ON_SERVER`, `TRY_ON_ON_DEVICE`) | Try-on photo policy: sent, deleted within a day; the selfie wording names fal and Google | A new **avatar** policy: the photo and avatar are stored encrypted in his account until he deletes them, and the policy names every processor (fal, FASHN, Google, AWS). The try-on policy then covers only the dressed pictures | **Change** (needs legal wording) |

### Server

| Part | Today | Becomes | Verdict |
|---|---|---|---|
| `server/tryon.mjs` `handleTryOn` | Body checks, provider load, Premium or open access, budget hold and settle, one synchronous provider call with a 40 s, 120 s or 220 s limit, one log line | The route **starts a job** and answers with its id; a job runner does the stages. Keep `checkTryOnBody` (reworked for `avatarId`), the access locks, `holdTryOn` and `settleTryOn`, the spend file, and the "never log the photo" rule | **Change** (split into route, runner and budget) |
| `server/tryon.mjs` budget (`holdTryOn`, `settleTryOn`, `tryOnLedger`) | Reserve the most a request can cost, settle what it paid, daily and per-account caps | Same, but held **per stage** (an avatar job about $0.17, a look $0.27 to $0.37) and priced from the config module | **Keep**, priced from config |
| `server/providers/fal-tryon.mjs` | FASHN v1.6 on fal: outer top first, then trousers, `mode: balanced`, data URL only; any failure becomes a generic `provider_error` with no status | One FASHN stage per piece: **trousers first, then the outer top**, `mode: quality`; errors mapped by HTTP status; one log line per stage. Model id, mode and price move to config | **Change** |
| `server/providers/selfie-body.mjs` | On every try-on: Gemini selfie check, nano-banana body drawing (`fal-ai/nano-banana/edit`, 9:16) or Gemini image, Gemini body check, one retry with the problems named | **Avatar pipeline**, run once: `google/nano-banana-2.1/edit`, **4 images in one call**, selfie plus body template; scored by MediaPipe Pose, Rekognition CompareFaces and Gemini 2.5 Flash; he picks. `bodyPrompt`, `toThreeByFour` and `bodyProblems` are reusable starting points | **Replace** |
| `server/providers/scene.mjs` | Fixed words for venue, light and mood, fed into the body prompt. `cleanScene` drops unknown ids | The **venue and time of day stage** (nano-banana-2.1 edit on the dressed picture, 1K phone, 2K desktop). Keep the id-only rule and the tables; drop mood from the body (the avatar is drawn in a plain studio) | **Keep, move** to its own stage |
| `server/providers/gemini-image.mjs` (`googleError`, `ask`-style calls, `generate`, `pickCheckModel`) | Shared Google helpers. **`googleError` treats any message containing "billing" as `billing_required` (not retryable)**, which the design says turns every 429 into a permanent error | One Google client in the provider layer: map by status first, `billing_required` only on `limit: 0`, 404 means model retired or renamed, which moves on to the next model in the config list | **Change** (move the Google helpers out; the outfit-picture code stays where it is) |
| `server/ai.mjs` `virtual_try_on` service and `src/core/ai/services.ts` | A second, unused try-on contract that retries once, which could pay twice | Remove, or point it at the job runner | **Delete** (ask, see question 9) |
| No shoes stage | Shoes are put on only in the selfie's drawn body | **FASHN API `tryon-max`**, `generation_mode: fast`, `resolution: 1k`, `balanced` as the fallback | **New** |
| No final check | n/a | Rekognition face against the avatar, Gemini piece-by-piece and venue and time-of-day check | **New** |
| No garment pipeline (try-on) | `piecesToWear` takes only Praxis library reference pieces (`referencePiecesFor`); any other piece gives `garments_unavailable` | Every piece, wardrobe included, goes through cut-out (FASHN Background Remove) and Gemini sort and check, and is marked try-on ready | **New** |

### Stand-in and tests

| Part | Today | Becomes | Verdict |
|---|---|---|---|
| `scripts/tryon-standin.mjs` | Fakes Gemini (model list, checks, image) and fal (nano-banana, FASHN); modes `pass`, `noface`, `child`, `notme` | Extend to every provider in the design: nano-banana-2.1 (4 images), FASHN API (`tryon-max`, background remove), Rekognition `CompareFaces`, and error modes by status (429, 404, 422, 5xx, queue delay) | **Keep, extend** |
| `src/core/__tests__/tryon.test.ts` (14) | Request, outcomes, steps, adapter, route checks | Rework for `avatarId` and job stages | **Change** |
| `src/core/__tests__/fal-tryon.test.ts` (10 and 1 skipped) | FASHN order, budget, account locks | Rework for the new order and mode, status mapping, per-stage budget | **Change** |
| `src/core/__tests__/selfie-tryon.test.ts` (13) | The selfie body step, scene words, route rules | Most cases move to avatar tests; the scene cases move to the venue stage | **Replace** |
| `src/core/__tests__/open-access.test.ts` | `VITE_OPEN_ACCESS` skips the gate | Keep as long as open access exists | **Keep** |
| `e2e/suites/04-tryon.mjs` (P3-4a to P3-4g) | Page journey against the mock | Split into avatar and try-on suites; P3-4g (selfie build) becomes an avatar scenario | **Change** |

---

## 2. Accounts, storage and consent today

**Accounts.** Postgres (`server/db.mjs`, `DATABASE_URL`). `users` (`user_id`, `email`, `premium`), sessions by
cookie (`server/auth/sessions.mjs`), magic-link sign-in (`server/auth/magic-link.mjs`). Premium is a column
set by `POST /api/account/premium` (a preview plan). `TRYON_OPEN_ACCESS` lets visitors try on without an
account, counted by network address.

**Consent.** The `consents` table keeps every grant and withdrawal, keyed by account or anonymous session
(`1762200000100_users-and-consents.sql`). **Only the account consents given on the sign-in form reach it**
(`magic-link.mjs`). Photo consents (`try_on`, `face_colour`, `wardrobe_garment`) are written only to the browser
(`grantConsent` in `src/core/images.ts`, key `praxis_image_consent`). The server checks only the
`consentVersion` string the page sends. `GET /api/account/consents` and `POST /api/account/consents/withdraw`
already exist.

**Photos.** None are on the server today. The try-on photo, the Style DNA photo and wardrobe photos live in
sessionStorage (`IMAGE_KEYS`, `src/core/data.ts`). Server wardrobe rows (`wardrobe_items`) hold slot, label,
source and colour, with no photo. `GET /api/account/export` and `POST /api/account/delete` say "photos are never on
the server".

**Object storage.** `server/storage.mjs`: a private S3-compatible bucket (SeaweedFS locally, a Railway bucket on
staging) with `put`, `get`, `getBytes` and `exists`. It is used today for catalogue cut-outs. Its `put` sets
`Cache-Control: public, max-age=31536000, immutable`, which suits cut-outs but not a personal picture. It has
**no encryption and no delete**.

**Disk.** `VISUALS_DIR` holds generated outfit pictures (not customer pictures) and `tryon-spend.json`.

**What the encrypted avatar store can build on:**
- The bucket client, adding `delete` and `list(prefix)`, no public cache header, and server-side encryption.
- **Envelope encryption in the gateway**: a random data key per object, AES-256-GCM, with the key wrapped by a
  master key from the environment (or a KMS). Only ciphertext reaches the bucket, so "only he can open it"
  holds even with bucket access.
- A new table `avatars` (`avatar_id`, `owner_user_id` REFERENCES `users` ON DELETE CASCADE, `status`
  draft, approved or deleted, `build_class`, `height_band`, `object_key`, `wrapped_key`, `consent_version`,
  `created_at`, `approved_at`). **No weight column.**
- Account controls: `controls.mjs` `delete` must also remove the bucket objects (the cascade can't). `export`
  must list the avatar, and say whether the picture itself is included.
- Sessions: an avatar is only served through the gateway to its owner's session, never by a bucket URL.
- Consent: record the avatar consent in the `consents` table, which needs a new route. The browser-only
  record isn't enough for a stored picture.

---

## 3. Is there a Python service for MediaPipe Pose on the server?

**Yes.** `services/ai` is a FastAPI service (Python 3.12, CPU torch, pinned requirements, its own Dockerfile).
The gateway reaches it at `AI_SERVICE_URL` (`server/ai-service.mjs`). It has no public address on Railway, and it
runs in `docker-compose.yml`. Today it serves `/health`, `/cutout` (BiRefNet) and `/embed`
(Marqo-FashionSigLIP). It runs one inference at a time and bakes model weights into the image at build time.

**MediaPipe is not installed in it.** Adding Pose means:
- the `mediapipe` package in `requirements.txt` (check it resolves against the pinned `numpy==2.5.4`, since
  mediapipe has pinned older numpy before);
- the `pose_landmarker` `.task` model baked in by `app/download.py`;
- a `POST /pose` endpoint returning landmark visibility (head, ankles), person count and bounding box. Never
  the picture.

`AI_MODELS=off` and the test stand-in pattern already cover CI.

**Two alternatives:** run Pose in the browser with the same `@mediapipe/tasks-vision` 1.1.0 the page already
loads (it includes `PoseLandmarker`), but the design scores bodies on the server; or drop Pose and lean on
the Gemini check.

The existing `/cutout` (BiRefNet) could also stand in for FASHN Background Remove in the garment pipeline.
It is slow on CPU (tens of seconds), so batch only.

---

## 4. Plan, in seven parts

Each part ends with `npm run typecheck`, `npm test`, and no real provider calls. The stand-in grows with each
part.

### Part 1. Provider layer

One config module and one client per provider, with errors mapped by status.

- **New:** `server/engine/config.mjs`, with every model id, endpoint, setting, price, time limit and fallback list
  (nano-banana-2.1, FASHN v1.6 on fal, FASHN API `tryon-max` and background remove, Gemini 2.5 Flash,
  Rekognition, IC-Light as an option). Each provider's parameter names are taken from its `llms.txt` or
  docs.fashn.ai, with the source noted beside each.
- **New:** `server/engine/providers/fal.mjs` (sync and queue, data URL or fal-host URL), `fashn.mjs`,
  `gemini.mjs` (JSON-schema calls, from `gemini-image.mjs`'s helpers), `rekognition.mjs` (AWS SDK
  `CompareFaces`, bytes only), and `errors.mjs` (status first: 429 means retry with backoff; only `limit: 0`
  means no quota; 404 means move to the next model; 422 means input refused; 401 or 403 means configuration).
- **New:** `server/engine/log.mjs`, one line per stage (job id, stage, outcome, status, ms, cost, scores),
  with a guard that refuses data URLs, base64 and image URLs.
- **Changes:** `server/providers/gemini-image.mjs` imports the shared Google client and the fixed `googleError`.
  `scripts/tryon-standin.mjs` gains the new endpoints and error modes. `.env.example` lists the new variables.
- **Tests:** `engine-config.test.ts` (every stage has a model, price and limit; fallbacks exist),
  `engine-errors.test.ts` (a 429 with "billing" in the message is retryable; `limit: 0` is not; 404 moves to
  the next model; status mapping for each provider), and `engine-log.test.ts` (a line with a data URL or
  base64 is refused).

### Part 2. Job runner

Long, staged work out of the request.

- **New:** `server/engine/jobs.mjs` with job record, stages, per-stage retries by cause, backoff, cancellation,
  and budget hold and settle per stage (moved from `server/tryon.mjs`). Jobs and their status sit in Redis
  (`server/redis.mjs`, as `server/catalogue/process.mjs` queues already do), with expiry. Pictures between
  stages are held in memory, or in the encrypted store, never on local disk (see question 5).
- **New routes** in `server/tryon.mjs` or a new `server/engine/routes.mjs`: `POST /api/jobs` returns `{ jobId }`;
  `GET /api/jobs/:id` returns the stages so far (or SSE); `DELETE /api/jobs/:id` cancels.
- **Changes:** `server/index.mjs` (routing), `server/tryon.mjs` (budget kept, synchronous call removed),
  `src/core/adapters/tryonHttp.ts` (start, follow, cancel), `src/core/tryon.ts` (`runTryOn` follows stages).
- **Tests:** `engine-jobs.test.ts` (stage order, retry by cause, backoff, cancel stops spend, a stage that
  fails names its stage, budget held per stage, a late result for a cancelled job is dropped), and
  `tryon.test.ts` reworked.

### Part 3. Avatar in the browser

The selfie check, the details and the pick.

- **New:** `src/core/adapters/selfieCheck.ts`, using Face Landmarker (shared loader from `onDevice.ts`) for
  one face, face size, yaw and pitch, blur (variance of the Laplacian on the face crop) and light.
  `src/a/screens/avatar/*` covers the photo, height, weight and build, waiting, the four candidates, and
  "This is me" or "a new photo". The copy never says the drawn body is his own body.
- **Changes:** `src/shared/body.mjs` gains BMI and build class (weight is used, then dropped) and height band to
  body template. `src/core/images.ts` gains the avatar policy and consent version. `src/a/ConceptA.tsx`
  gains the routes. `src/a/lib/user.ts` gates them (sign-in needed to store an avatar).
- **Tests:** `selfie-check.test.ts` (thresholds on fixed landmark sets), `body.test.ts` (BMI to class, his pick
  wins, weight never in any output or request), and the e2e suite `e2e/suites/xx-avatar.mjs` (phone and
  desktop, light and dark, 44 px controls, decline consent, a new photo, delete).

### Part 4. Avatar on the server

Draw, score, store encrypted.

- **New:**
  - `server/engine/avatar.mjs`: the photo-acceptable check (Gemini 2.5 Flash, strict on age), drawing four
    candidates with nano-banana-2.1 at 9:16 (selfie, template and prompt), and scoring with Pose, Rekognition
    and Gemini.
  - `server/engine/avatar-store.mjs`: envelope encryption, put, get, delete and list.
  - Migration `server/db/migrations/…_avatars.sql`.
  - `POST /api/avatar` (a job), `GET /api/avatar` (his approved avatar, through the gateway),
    `POST /api/avatar/approve`, `DELETE /api/avatar`.
  - Body template images in a server-only folder.
  - `services/ai`: `POST /pose` and the model download.
- **Changes:**
  - `server/storage.mjs`: `delete`, `list`, no public cache header for avatar keys.
  - `server/auth/controls.mjs`: delete the objects, export the avatar.
  - `server/auth/routes.mjs`: record the avatar consent server-side.
  - `docs/privacy.md` and `docs/data-schemas.md`.
- **Tests:**
  - `avatar.test.ts`, against the stand-in: a child is refused before any picture; four candidates are scored
    and ranked; scores are logged and pictures are not; no candidate passing means a new photo.
  - `avatar-store.test.ts`: the ciphertext in the bucket is not the picture; the wrong owner can't read it;
    delete removes the object and the row.
  - Account delete removes the avatar.
  - `services/ai/tests/test_pose.py`, with `AI_MODELS=off`.

### Part 5. Garments

Every piece try-on ready, wardrobe included.

- **New:** `server/engine/garments.mjs` (cut-out via FASHN Background Remove, or `/cutout` as the fallback, then
  the Gemini sort and check, then try-on ready with slot and layer). It sits in a queue like
  `server/catalogue/process.mjs`. Migration: try-on fields on `wardrobe_items` (and products), with
  `tryon_ready`, `slot`, `layer`, `photo_type` and `cutout_key`.
- **Changes:**
  - `src/a/screens/Wardrobe.tsx` and `src/a/screens/moment/You.tsx`: wardrobe photos leave the tab only
    under a new consent, are stored encrypted, and a failed check asks for a new photo.
  - `server/providers/fal-tryon.mjs` `piecesToWear` reads try-on-ready pieces, not only library references.
  - The styling service picks only looks whose pieces are all ready.
- **Tests:** `garments.test.ts` (slot and layer sorting, a failed check, already-cut pieces skipped, wardrobe
  photo encrypted), and the looks filter.

### Part 6. Try-on

Dress the approved avatar.

- **New:** `server/engine/tryon-job.mjs`, with these stages:
  1. trousers (FASHN v1.6, `bottoms`, `quality`)
  2. outer top (`tops`, `quality`)
  3. shoes (FASHN API `tryon-max`, `fast`/`1k`, `balanced` on a shoes miss)
  4. venue and time of day (nano-banana-2.1 edit, 1K or 2K by device, words from `scene.mjs` tables)
  5. final check (Rekognition face against the avatar; Gemini per piece and per scene)

  Retry by cause: rerun the stage for bad luck; ask for a new photo or piece for an input problem; back off
  and then the next model for provider trouble.
- **Changes:**
  - `server/providers/fal-tryon.mjs`: the order, the mode, errors by status. Its parts may fold into
    `tryon-job.mjs`.
  - `server/providers/scene.mjs`: time of day becomes day or night as the design says (check against the
    four ids the intake uses today).
  - `server/tryon.mjs`: `checkTryOnBody` takes `avatarId`.
  - `selfie-body.mjs`: removed once the avatar works.
- **Tests:**
  - `tryon-job.test.ts`, against the stand-in: stage order; the face never redrawn (the avatar's face crop goes
    unchanged into each stage's check); the shoes fallback; the venue fallback; a failed final check reruns the
    right stage; the per-look cost stays inside the $0.37 cap.
  - `fal-tryon.test.ts` reworked.

### Part 7. Result screens

What he sees.

- **Changes:**
  - `src/a/screens/moment/TryOn.tsx`: no photo step when an avatar exists, honest stage progress (no
    percentages), and the result as the biggest thing on screen.
  - New failure copy by cause.
  - "Make an avatar" when he has none.
  - `src/a/screens/moment/Results.tsx`: the "See it on me" entry.
  - `Frame` caption: "Your face from your avatar. Your body is drawn".
  - `docs/TRY-ON.md` rewritten.
- **Tests:** `e2e/suites/04-tryon.mjs` reworked (avatar present or absent, each failure cause, a stopped job,
  budget used up, 390x844 and 1440x900, light and dark, reduced motion); copy checks for UK English and the
  drawn-body wording.

---

## 5. Open questions

1. **Selfie or full-length photo for the avatar.** The design draws from a selfie and a template. When he gives
   a full-length photo, do we still draw four candidates, or dress his photo as it is (as today's full-length
   path does)?
2. **Weight.** Is weight asked every time he remakes the avatar, or is the build class editable on its own
   afterwards? Should the BMI class be shown to him? Some may find it sensitive.
3. **Body templates.** Who makes the height-band template images, and under what licence? Are they generated
   once and checked in, or photographs?
4. **Encryption keys.** Is a master key in the gateway's environment enough for V1, or do you want a KMS
   (AWS KMS sits alongside Rekognition)? "Only he can open it" can't be true against the server operator
   without client-side keys. Is server-side envelope encryption the intended meaning?
5. **Pictures between stages.** The rules allow pictures only in the encrypted avatar store. Can that store also
   hold a job's in-between pictures and the final try-on pictures (deleted with the job or kept as "his
   looks"), or must they live only in memory? Memory-only means a job can't survive a gateway restart.
6. **Rekognition.** Which AWS account and region? Rekognition sends face data to AWS, so it must be named in the
   consent wording. Is CompareFaces acceptable under the Lebanon launch's privacy text?
7. **MediaPipe Pose placement.** Is adding `mediapipe` to `services/ai` (a bigger image and a numpy pin
   risk) your choice, or is Pose in the browser on the returned candidates acceptable?
8. **Garment cut-out.** FASHN Background Remove (credits, per the design) or the BiRefNet `/cutout` already in
   `services/ai` (free, slow on CPU)? Maybe FASHN for wardrobe pieces on demand and BiRefNet for the catalogue
   batch?
9. **The unused `virtual_try_on` service contract** (`server/ai.mjs`, `src/core/ai/services.ts`). Delete it,
   or route it to the job runner?
10. **Access.** Do the avatar and try-on stay Premium-only once open access ends? Does an avatar need a signed-in
    account (it must, to be stored), and what happens to a guest's avatar job?
11. **Time of day.** The design says day or night. The intake has four values (`SUNRISE`, `DAY`, `SUNSET`,
    `NIGHT`). Collapse them to two, or keep four in the picture?
12. **Today's uncommitted selfie work.** Commit it as it is on its own branch before Part 1 starts, or leave it
    uncommitted until it is replaced?
13. **Spend for the first real runs.** Parts 4 and 6 need real calls to tune thresholds. What cap per part?

## Progress

- **Part 1, the provider layer (2026-12-11):** done. `server/engine/` config, adapters, errors, scrub, SigV4,
  spend guard; the stand-in rewritten; tests in `src/core/__tests__/engine-*.test.ts`.
- **Part 2, the job runner (2026-12-11):** done. `POST/GET/DELETE /api/jobs` and `POST /api/jobs/:id/retry`
  (`server/engine/routes.mjs`), the runner (`runner.mjs`), the avatar and try-on stages (`pipelines.mjs`), the
  in-memory job store (`store.mjs`) and one log line per stage (`log.mjs`). `/api/tryon`, `server/tryon.mjs`,
  `fal-tryon.mjs` and `selfie-body.mjs` were removed. A selfie is an avatar job, then a try-on job on the
  best drawing (marked drawn) until "This is me" arrives in Part 3. Stand-in jobs count against in-memory
  caps of $100; real mode keeps the file ledger with caps of 0. Still open: MediaPipe Pose for full length
  (Gemini judges it for now), and `docs/TRY-ON.md` still describes the old route.
- **Part 3, avatar in the browser (2026-12-11):** done, except the account store it hands over to. `/avatar`
  (`src/a/screens/avatar/Avatar.tsx`): consent `avatar-2026-12-11` naming fal, FASHN, Google and AWS; camera
  or upload, with HEIC, PNG and large photos turned into a JPEG in the browser (`src/core/photoPrep.ts`; HEIC
  only where the browser can decode it); the selfie check with Face Landmarker (`src/core/selfieCheck.ts`,
  thresholds in `SELFIE_THRESHOLDS`, a hint per problem for a phone and a desktop); height, weight and build
  (`src/core/units.ts`, `bodyFrom` in `src/shared/body.mjs`: the weight becomes a build class on the server
  and is dropped); the drawings and "This is me" (`src/core/avatar.ts`, `src/a/ui/CandidatePicker.tsx`).
  Still open: "This is me" keeps the choice in the tab only until Part 4's encrypted store exists, and the
  try-on doesn't use the chosen avatar until Part 6.
- **Part 4, the avatar job on the server (2026-12-11):** done on stand-ins.
  - Stages: check (Gemini) → describe (build class from height and weight, his pick wins; the height band
    and build pick a template; Pose says whether his photo is already full length) → draw (one Nano Banana
    2.1 edit call, 4 at 9:16, skipped for a full-length photo) → score (Pose, then Rekognition on a face crop
    cut at full resolution, then Gemini for plain clothes and glitches; best two kept; none pass: one
    redraw, then `photo_retake`). The job ends with the candidates; `POST /api/avatar/approve` stores the
    pick and drops the job and his photo.
  - MediaPipe Pose runs in `services/ai` (`POST /pose`); mediapipe 1.3.0 resolves against the pinned
    numpy 2.5.4. Tried on the real library with the full model: 11 of 12 full-length photos pass, the one
    with its head cut off fails (`JOBS.avatar.headTopFactor`).
  - Store: `server/engine/avatar-store.mjs`, envelope encryption (AES-256-GCM, a key per avatar wrapped by
    `AVATAR_STORE_KEY`, both bound to the owner), migration `1762200000800_avatars.sql` (no weight column,
    one avatar per account, consent recorded in `consents`), routes in `avatar-routes.mjs`. Account delete
    removes the bucket object; export lists the avatar without the picture.
  - Templates: `scripts/body-templates.mjs` (dry run by default; `--real --max-usd` writes to
    `server/engine/templates/review/` for review). Not yet generated.
  - Tests: `avatar-engine.test.ts` (23), `services/ai/tests/test_pose.py` (5).

- **Part 5, garments (2026-12-11):** done on stand-ins.
  - Order agreed with Sami: Gemini checks the photo first (slot, flat-lay or on-model, sharp, whole, one
    piece), and only a photo that passes is cut out (FASHN Background Remove). A failure costs $0.003, not $0.078.
  - `server/engine/garments.mjs`: the verdict and reasons (`RETAKE`, such as "Lay it flat on a plain surface"),
    his wardrobe photo as a job (`kind: "garment"`: check, cutout, keep), and the batch for library and retailer
    pieces (`scripts/garments.mjs library|retail`, dry run by default, `--real --max-usd`).
  - `server/engine/garment-store.mjs` and migration `1762200000900_garment-checks.sql`: library and retailer
    cut-outs in the bucket; his cut-outs sealed like the avatar, his photo dropped. Removing the piece or the
    account removes them.
  - Recommender: `src/core/tryonReady.ts`. A look offers See it on me only when its worn pieces (outermost top,
    bottoms, shoes) are all ready (agreed). Retailer pieces carry `tryOnReady` from product matching; library and
    wardrobe pieces come from `GET /api/garments/ready`. With the mock try-on adapter nothing changes.
  - Wardrobe: a new consent (`wardrobe-server-2026-12-11`, names Google and FASHN); each piece with a photo can
    be made ready, and a failed photo shows the reason and Try another photo.
  - The try-on job reads the ready cut-outs since Part 6.
  - Tests: `garments.test.ts` (22).
- **Part 6, the try-on job (2026-12-11):** done on stand-ins. In `server/engine/pipelines.mjs` (not a new
  `tryon-job.mjs`).
  - It dresses his approved avatar (`avatar: "approved"`, the avatar's own consent) in the look's ready cut-outs.
    The page names the pieces (`pieces`: source, id, slot); a worn piece that isn't ready refuses the job.
  - Stages: trousers (v1.6 `bottoms`), the shirt under a jacket when it is ready (v1.6 `tops`), the outer top
    (v1.6 `tops`), shoes (Try-On Max `fast`/`1k`), venue (Nano Banana 2.1, 1K or 2K, day or night, no other
    people), final check. The dressed picture is kept in the job, in memory, between passes.
  - Reruns, once per stage to blame (`JOBS.kinds.tryon.reruns`):
    - face drift, another person, the wrong place or time of day: the venue step alone;
    - a wrong piece: that piece's pass, put on over the latest dressed picture so the other pieces aren't
      made again, then the venue step (it has to set the new picture). A wrong shirt puts the jacket back on
      over it;
    - a piece right before the venue step but wrong after it: the venue step, not the piece;
    - wrong shoes: Try-On Max again at `balanced`, as the design table says.
    - The same miss twice ends the job (`check_failed`, not retryable).
  - `SHOES_IN_SCENE=true` skips Try-On Max: the venue step gets the shoes' cut-out and draws them, and a shoes
    miss reruns the venue step.
  - A first pass costs about $0.35 (phone) or $0.36 (desktop) with the shirt pass, inside $0.37; a rerun goes over.
  - The time of day defaults to day when he gave none.
  - Not yet: the try-on screen still sends his photo or the avatar job's drawing (both still accepted). Part 7
    switches it to `avatar: "approved"` with `tryOnPieces(look)` (src/core/tryonReady.ts).
  - Tests: `tryon-job.test.ts` (31), and `engine-routes.test.ts` updated.

- **Part 7, the try-on screens (2026-12-11):** done on stand-ins.
  - With the engine on (`VITE_TRYON_ADAPTER=http`), See it on me dresses his approved avatar
    (`screens/moment/AvatarTryOn.tsx`); no photo is taken there. No avatar: "Make my avatar". The photo
    walk-through stays for the on-device mock.
  - Running: the stages in order (the trousers, the shirt, the jacket, the shoes, the place and the light, a
    last check), done, in progress and to come, no percentages, with Stop (which stops the job on the server).
  - Result: edge to edge in its half beside the look's details on desktop; full width at 3:4 on a phone. The
    wording goes under the title, never over the picture: "The face is based on your selfie. The body is drawn
    from the build and height you chose."
  - Every error code has words (`ERROR_COPY` in `src/core/tryonJob.ts`), by what he can do: his photo (a new one,
    and why), our side (not available right now, no Try again), busy (Try again after a minute, counted down),
    a timeout or a provider's error (one Try again), the look, today's limit, the account.
  - Your data: his avatar, how it was made, and Delete my avatar (asks first).
  - Tests: `tryon-errors.test.ts` (every code the engine's files can send has its own words; the states;
    the calls) and `ui/__tests__/tryon-screens.test.tsx` (each screen state and each way forward).
  - Not yet: the avatar page doesn't bring him back to the look after he approves; `e2e/suites/04-tryon.mjs`
    still walks the mock photo flow only.
- **Stack evaluation (2026-12-11):** `scripts/eval-ai-engine.mjs`, built and tested on the stand-in, not run on
  the real providers (the owner runs it). Stacks are `STACKS` in `server/engine/config.mjs`: the picks, and one
  stack for each option in docs/ai-engine.md, each changing one step. New capabilities for the options, from
  their schemas: `createModel` (FASHN Model Create), `dressInOne` (Nano Banana, every piece in one call),
  `fluxTryOn` (fal `fal-ai/flux-pro/v1/vto`, the pieces as one composite) and `relight` (fal
  `fal-ai/iclight-v2`). Pruna is listed and never run: no endpoint with a published schema was found.
  Tests: `src/core/__tests__/eval-ai-engine.test.ts`.
- **Face match on Praxis's own service (2026-12-12):** AWS Rekognition is replaced, at the owner's choice, by
  `POST /face/compare` on the ai service (`services/ai/app/face.py`): YuNet finds the faces, SFace compares
  them, both from the OpenCV Zoo pinned by commit and SHA-256. `compareFaces` keeps its shape (similarity 0 to
  100, now SFace's cosine × 100) and is free. `minSimilarity` is 65 for now: on the library photographs
  different men scored 34 to 54 and the same man 86 to 91; it is to be set from real selfies with the eval
  script. The avatar wording no longer names AWS, so its consent is `avatar-2026-12-12`. The Rekognition
  client and SigV4 signer were moved out of the repository (never committed).
