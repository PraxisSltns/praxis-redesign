# Providers

## AI service providers

`<name>.mjs` files for `server/ai.mjs` export `id`, `version`, `billable`, `SERVICES` (the services they answer) and `run(request, { signal })`. See `docs/AI-SERVICES.md`.

- `shopify-feed.mjs`: real pieces from one Shopify store for `?stock=live` tabs (`product_matching`). It reads the store's list with `server/retailers/shopify.mjs`, the same reader the catalogue import uses.
- `gemini-free.mjs`: the stylist's words (`styling_explanation`) on Gemini's free tier. Switches on when `GEMINI_API_KEY` is set; text only, never a photo.

## Try-on

Try-on no longer plugs in here through `TRYON_PROVIDER`: see the AI engine below. `example.mjs` is the
old provider shape and nothing loads it any more.

## The AI engine (`server/engine/`)

The new engine from `docs/ai-engine.md` doesn't use the provider modules in this folder. Its models,
addresses, settings and prices are all in `server/engine/config.mjs`. It has one adapter per capability
(`server/engine/adapters.mjs`), one error mapping (`errors.mjs`) and a spend guard (`spend.mjs`). It runs
against `scripts/tryon-standin.mjs` unless `AI_ENGINE=real`.

Try-on is no longer a provider here: `POST /api/tryon`, `fal-tryon.mjs` and `selfie-body.mjs` were retired
(2026-12-11). Pictures are made by jobs (`server/engine/runner.mjs`, `pipelines.mjs`, `routes.mjs`):
`POST /api/jobs` starts an avatar or try-on job, `GET /api/jobs/:id` reports its stage and result,
`DELETE /api/jobs/:id` stops it and `POST /api/jobs/:id/retry` carries on from the stage that failed.
In real mode a job needs `ALLOW_BILLABLE_IMAGES=true`, a signed-in Premium account (or
`TRYON_OPEN_ACCESS=true`), the engine caps `AI_ENGINE_BUDGET_USD` and `AI_ENGINE_DAILY_USD`, and fewer than
`AI_ENGINE_ACCOUNT_DAILY_CAP` jobs today (default 10). `GET /api/health` shows the engine's spend under
`tryOn.engine`.
