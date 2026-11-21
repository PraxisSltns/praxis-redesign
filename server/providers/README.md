# Providers

## AI service providers

`<name>.mjs` files for `server/ai.mjs` export `id`, `version`, `billable`, `SERVICES` (the services they answer) and `run(request, { signal })`. See `docs/AI-SERVICES.md`.

- `shopify-feed.mjs`: real pieces from one Shopify store for `?stock=live` tabs (`product_matching`). It reads the store's list with `server/retailers/shopify.mjs`, the same reader the catalogue import uses.
- `gemini-free.mjs`: the stylist's words (`styling_explanation`) on Gemini's free tier. Switches on when `GEMINI_API_KEY` is set; text only, never a photo.

## Try-on providers

A provider is one file here, `<name>.mjs`, chosen with `TRYON_PROVIDER=<name>` on the server.
None is active by default. `example.mjs` shows the shape and never calls anything.

```js
export const id = "my-provider";        // shown on the result, for tracing
export const version = "2026-10";       // the provider's model or API version
export const billable = true;           // true if a call costs money (needs ALLOW_BILLABLE_IMAGES=true)

/**
 * request: { requestId, outfitId, garmentIds, person: { image (data URL), width, height } }
 * Returns the GeneratedImage shape from src/core/vision.ts:
 *   { status: "ready", storageRef: "https://..." | "data:image/...", width, height, modelVersion,
 *     retention: { deletable: true, deleteAfter } }
 * or { status: "failed", error: { code, message, retryable } }.
 * Read the API key from process.env inside this file. Never log the photo.
 */
export async function tryOn(request, { signal }) { ... }
```

Garment pictures for a request come from the catalogue by `garmentIds`. Turning a provider on also
needs the page built with `VITE_TRYON_ADAPTER=http` and `VITE_ALLOW_BILLABLE_IMAGES=true`, and the
try-on consent wording (src/core/images.ts, `TRY_ON_SERVER`) reviewed before launch.

### `fal-tryon.mjs`: FASHN on fal.ai (built, switched off)

`TRYON_PROVIDER=fal-tryon` and `FAL_KEY`. Puts the look's outermost top, then its trousers, on the
customer's photo (two pictures, $0.075 each by fal's model page on 2026-11-21). The pieces' pictures come
from Praxis's library photographs by id. `sync_mode` is on, so the picture comes back in the answer and
no fal address reaches the page.

Before it can run, `server/tryon.mjs` needs all of these:

- `ALLOW_BILLABLE_IMAGES=true`
- a signed-in account with Premium on the server
- a budget: `TRYON_BUDGET_USD` (in all) and `TRYON_DAILY_USD` (a day). Both are 0 when unset, so nothing runs
- under `TRYON_ACCOUNT_DAILY_CAP` try-ons today for that account (default 5)

`GET /api/health` shows the spend under `tryOn`. `FAL_API_BASE` (default `https://fal.run`) and
`FAL_TRYON_MODEL` (default `fal-ai/fashn/tryon/v1.6`) can be changed. Tests point `FAL_API_BASE` at a
stand-in.
