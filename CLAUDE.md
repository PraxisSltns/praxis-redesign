# Praxis: UI/UX revamp

## 1. Product

Praxis is an AI personal stylist for men. V1 launches in Lebanon.

The promise: **dressed right in under a minute.**

It is a stylist, not a store. Looks build on clothes he already owns, and shopping fills the gaps.

## 2. Revamp principles

- **(a) Stylist, not store.**
- **(b) The outfit image is the biggest thing on every results screen,** mobile included.
- **(c) Earn every ask.** Sign-in, photos and payment come after a result he values.

## 3. Design rules

- Use only the existing CSS tokens in `src/a/a.css`. No new hex colours. The code already holds a few
  deliberate hard-coded colours (text on photographs, Apple Pay, the film): don't copy them.
- Tokens are set for light and dark (`[data-mode]`), so check both modes.
- `--faint` is for decoration, never text. Use `--muted` for secondary text.
- Playfair Display (`--font-display`) for display type; Geist (`--font-body`) for UI.
- Respect `prefers-reduced-motion`: `reduced` from `useJourney()` in React, the media query in CSS.
- Every interactive element is at least 44px tall.
- UK English in copy (colour, favourite).

## 4. Code map

Paths are under `src/a/`. Routes are in `ConceptA.tsx`, tokens and controls in `a.css`, structure in
`a-layout.css`, and the two-column shell in `ui/Stage.tsx`.

| Area | Owner | Also involved |
|---|---|---|
| Home page | `screens/Home.tsx` (includes the Style DNA banner) | `ui/OccasionCards.tsx`, `ui/HomeDemo.tsx` |
| Intake questions | `screens/moment/Question.tsx` (place, time, feel, budget; the occasion is picked on home) | `ChoiceList` and the "Step 1 of 4" `Count` in `ui/controls.tsx`; options in `../shared/catalog.ts` |
| Progress spine | `lib/spine.ts` (steps and state) | drawn by `Spine` (desktop) and `PhoneSpine` in `ui/TopBar.tsx` |
| Build screen | `screens/moment/Build.tsx` (its copy is in `wording()`) | `useStylingRun` in `lib/styling.ts`; `WorkingLine` in `ui/Frame.tsx` |
| Results | `screens/moment/Results.tsx` (print, action row, "Make it yours" cards) | `ui/LookDetails.tsx` (left column), `ui/Frame.tsx`, `ui/Thumbs.tsx`, `ui/LookFeedback.tsx` |
| Piece rows | `ui/PieceRow.tsx` | listed and totalled in `ui/LookDetails.tsx`; ticked by default in `lib/selection.ts` |
| Checkout sheet (PiecesSheet) | `ui/PiecesSheet.tsx` | shell in `ui/Sheet.tsx`; opened by `openBuy` in `Results.tsx` |
| "Why this look" (LookWhy) | `ui/LookWhy.tsx` | placed by `ui/LookDetails.tsx`; reasons come from the recommendation service, never written here |
| Wardrobe | `screens/Wardrobe.tsx` | storage in `../core/data.ts`; "Use something I own" is `YouItem` in `screens/moment/You.tsx` |
| Style DNA gate, dialog | `ui/Gate.tsx` | step order from `stepsFor` in `lib/user.ts`; route guard `DnaOnly` in `ConceptA.tsx` |
| Style DNA gate, steps | `ui/GateSteps.tsx` (intro, sign-in, Premium) | price in `../core/config.ts` (`PREMIUM`) |
| DNA steps | `screens/dna/DnaSteps.tsx` (photo, fit, week, taste) | build, result and saved view in `screens/dna/DnaResult.tsx`; URL answers in `lib/dna.ts` |

The mobile and desktop split, the `.a-body` scroll panel and the results print size are all in `a-layout.css`.

## 5. How to check work

The app runs on **localhost:3000**. That is the Node server, which serves the built `dist/`: rebuild to
see a change there. The Vite dev server (hot reload) is on its own port, 5173, set in `vite.config.ts`.

| Check | Command |
|---|---|
| App on localhost:3000 | `npm run build`, then `npm run dev:api` (reads `.env`; `npm start` does not) |
| Dev server, hot reload | `npm run dev` (localhost:5173) |
| Typecheck | `npm run typecheck` |
| Unit tests | `npm test` |
| End to end | `npm run build && npm run e2e` (starts its own server on 4173) |
| One e2e suite or scenario | `SUITE=3 npm run e2e` or `ONLY=S1 npm run e2e` |

Look at every UI change at 1440x900 and 390x844, in light and dark.

## 6. docs/CONCEPT-A.md is out of date

`docs/CONCEPT-A.md` no longer matches the live design (top nav, cards with shadows, Playfair Display,
brown accent). **The live build is the source of truth.**

## 7. Audit findings

1 (P0) Results: main button "Check out $600" ends at a disabled "Buying isn't open yet".

2 (P0) Results: reads as a shop. All pieces come pre-ticked into a $600 total; "Use something I own" is a side card next to the $9/month upsell.

3 (P0) Results, desktop: the left column scrolls inside its own panel (.a-body, 557px tall holding 778px), so pieces, reasons and feedback are hidden.

4 (P1) Style DNA: sign-in and $9/month come before any value.

5 (P1) Results: the reasons are good but hidden in a collapsed "Why this look".

6 (P1) Wardrobe: bare empty state, kept on one device, not linked to styling.

7 (P2) Results, mobile: the outfit image is about a third of the screen width.

8 (P2) Intake: "Step 1 of 4" counter versus a 6-stage progress spine.

9 (P2) Build screen: "I'm putting your looks together." shown above "Your looks are ready."

10 (P2) Home: Style DNA is a vague below-the-fold "Premium" banner.

11 (P3) Copy: mixed UK and US spelling.

12 (P3) Home: the Style DNA photo shows what looks like the Riyadh skyline for a Lebanon-first launch.

## 8. AI engine ground rules

- Never call a real paid provider (fal, FASHN, Google Gemini, AWS Rekognition) unless I have said so in this session and named a maximum spend. By default, use the stand-in gateway (scripts/tryon-standin.mjs).
- Never write a customer photo or any generated picture to local disk, and never log one: no data URLs, base64 or image links in logs or error messages. The only place a picture may be stored is the encrypted avatar store.
- Never store his weight. Store only the build class worked out from it.
- Don't commit or push unless I ask.
- After changes, run `npm run typecheck` and `npm test`. Run `npm run build` before testing on localhost:3000.
- Customer-facing copy is in UK English and never says a drawn body is his own body.
- Model ids, endpoints, settings and prices live in one config module.
- Before using any provider endpoint, read its official schema instead of guessing parameter names. For fal, that's https://fal.ai/models/<endpoint-id>/llms.txt. For FASHN, it's https://docs.fashn.ai.
- The design is in docs/ai-engine.md. Follow it, and ask me before departing from it.
