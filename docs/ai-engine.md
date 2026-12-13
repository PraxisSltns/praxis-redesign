# Praxis AI engine design (December 2026)

## Decisions

- The customer makes an avatar once, from a selfie or a full-length photo, plus his height, weight and build. He approves it. It is stored encrypted in his account, only he can open it, and he can delete it.
- Every try-on dresses his approved avatar. The dressing steps never redraw his face.
- His own wardrobe pieces must be tryable in V1.
- The occasion, venue and time of day he chose always appear in the try-on picture (see Scenes).
- It works in phone and desktop browsers. Only the selfie check runs on his device; everything else runs on the server.
- Faces are matched on Praxis's own ai service (OpenCV Zoo YuNet, MIT, and SFace, Apache-2.0), not AWS Rekognition (decided 2026-12-12): his face never leaves Praxis, and a match costs nothing. The pass mark is provisional until it is set from real, consenting selfies with `scripts/eval-ai-engine.mjs`.

## Avatar pipeline (once per customer)

| Step | Where | Model / API | Notes |
|---|---|---|---|
| Selfie check | browser | MediaPipe Face Landmarker (@mediapipe/tasks-vision) | One face, face size, head angle, blur, light. Free. |
| Photo acceptable | server | Gemini 2.5 Flash, JSON schema | Adult, suitable photo. Keep the adult check strict. |
| Body description | server code | none | Height and weight give a BMI and a build class; the build he picked wins. The height band picks a body template image. |
| Draw bodies | server | fal `google/nano-banana-2.1/edit`, 4 images in one call, 9:16 | Inputs: selfie, body template, prompt (plain fitted white tee, grey trousers, white trainers, plain studio, head to shoes). About $0.04 per image. |
| Score bodies | server | MediaPipe Pose, face match (OpenCV YuNet and SFace on Praxis's ai service), Gemini 2.5 Flash | Full length and one person; face crop against the selfie; plain clothes and no glitches. About $0.01. |
| He picks | browser | none | "This is me", or a new photo. |

Total: about $0.17 and 30 to 40 seconds, once per customer.

## Garment pipeline (once per piece)

| Step | Model / API | Notes |
|---|---|---|
| Cut out | FASHN Background Remove | Check its credit cost before relying on it. |
| Sort and check | Gemini 2.5 Flash | Slot (top, outer layer, bottom, shoes), flat-lay or on-model, quality. A wardrobe photo that fails asks him for a new photo. |

## Try-on pipeline (every look)

| Step | Model / API | Settings | Cost | Time |
|---|---|---|---|---|
| Choose 3 looks | Gemini 2.5 Flash (text) | Only looks whose pieces are all try-on ready | under $0.01 | seconds |
| Trousers | fal `fal-ai/fashn/tryon/v1.6` | category `bottoms`, mode `quality` | $0.075 | 12 to 17 s |
| Outer top | fal `fal-ai/fashn/tryon/v1.6` | category `tops`, mode `quality` | $0.075 | 12 to 17 s |
| Shoes | FASHN API, model `tryon-max` | generation_mode `fast`, resolution `1k` (`balanced` if the shoes come out wrong) | $0.075 ($0.15) | about 10 s |
| Scene | fal `google/nano-banana-2.1/edit`, two images: him, then an approved plate | 1K on phones, 2K on desktop; see Scenes | about $0.04 ($0.06) | seconds |
| Final check | Face match (YuNet and SFace) and Gemini 2.5 Flash | Face against the avatar; each piece against its photo; the scene check (see Scenes) | about $0.005 | seconds |

Total: about $0.27 to $0.37 and roughly a minute per look, plus any queue waits.

## Options to test against the picks

- FASHN Model Create with a face reference, instead of Nano Banana 2.1, for drawing the avatar.
- Try-On Max at `fast`/`1k` for every piece. It costs the same as v1.6.
- One call for clothes and shoes: Nano Banana 2.1, FLUX Virtual Try-On Pro or Pruna.
- IC-Light v2 (`fal-ai/iclight-v2`) instead of Nano Banana 2.1 for the scene (`SCENE_ENGINE=iclight`; see Scenes).

## Scenes

The try-on picture's background matches the occasion, venue and time of day he chose. The ids are the
page's own: `OCCASIONS`, `VENUES` for each occasion, `TIMES` (`SUNRISE`, `DAY`, `SUNSET` shown as "Early
evening", `NIGHT`) and `timesFor()`, held in `src/shared/occasions.mjs` so the page and the server read one list.
That gives 56 scenes.

### The scene spec

`sceneFor({ occasion, venue, time })` in `server/providers/scene.mjs` is plain code. It returns:

- **Setting:** what the place looks like for this occasion. A wedding garden is decorated; a date's restaurant has small tables for two and candles; a dinner restaurant has no candles. The setting is the same at every time of day.
- **Light, by time:**
  - `SUNRISE`: a low, soft sun from one side, the sky going from cool to warm, long, soft shadows.
  - `DAY`: bright natural daylight, neutral colour, short shadows.
  - `SUNSET`: a low golden sun from the side, a warm rim light on him, long shadows, the sky turning blue.
  - `NIGHT`: a dark sky and no daylight, lit only by the scene's own lights (street lamps, string lights, candles, bar lights), a warm key light on him, deeper shadows. On the beach: moonlight, and the lit wedding set behind him.
  - Indoors the time shows through the windows and the room's lamps: an office at night has its desk lamps on and the city's lights in the windows.
- **Camera:** eye level, roughly a 50 mm lens look, full length from head to shoes, feet on the ground with a contact shadow.
- **Place:** Mediterranean and Lebanese in feel (Beirut-style rooftops, the Mediterranean coast, mountain estates). No recognisable landmarks and no Gulf skylines.
- **Never:** other people, text, signs, logos or brand names. This line is in every scene prompt.

A missing time takes the occasion's own: `DINNER` night, `WORK` day, `DATE` early evening, `WEDDING` early
evening, `PARTY` night. A missing venue takes the occasion's first. A time `timesFor()` doesn't allow for the
occasion, or any id the catalogue doesn't have, is refused before a job starts (`invalid_request`).

`REMOTE` (a video call) is a home study. Whether that picture should be cropped to chest height is open.

### Background plates

`scripts/scene-plates.mjs` draws two empty plates (no people) for every scene with fal
`google/nano-banana-2.1` at 3:4, from the scene spec alone: 112 plates, about $0.04 each, about $4.48 in all.
Before spending anything it prints the number and the estimate and waits for "yes"; it stops before a call that
could pass `--max-spend`. The plates stay in memory and show on a review page on this machine, in a grid by
occasion, venue and time. Only a plate approved there is written, as
`server/engine/plates/<OCCASION>-<VENUE>-<TIME>-<1|2>.jpg`: the static assets the scene step uses.
`--review` opens the page for the approved plates without drawing; `--only` redraws chosen scenes.

### The scene step

- **Nano Banana 2.1 (the pick):** one `google/nano-banana-2.1/edit` call with two images, the dressed avatar first and the plate second. The prompt keeps his face, body, pose, clothes and shoes exactly as in image 1, stands him in image 2's scene at the right scale, relights him to match, adds his contact shadow and allows no other people. 1K on phones, 2K on desktop. With `SHOES_IN_SCENE=true` the shoes' picture is image 3. Until a scene has an approved plate, the scene is drawn from the spec's words.
- **IC-Light v2 (`SCENE_ENGINE=iclight`):** his cut-out (BiRefNet on Praxis's ai service, free) is stood on the plate at 80% of its height with a contact shadow, then `fal-ai/iclight-v2` relights the whole picture to the scene's light. Its schema has no background-image input, so the plate goes in already composited. It needs a plate and can't draw shoes.
- The prompt templates are `SCENE_PROMPTS` in `server/engine/config.mjs`.

### The scene check

Gemini 2.5 Flash with a JSON schema, on the finished picture and the dressed picture before the scene step:
`timeOfDayMatches` (against the time he asked for), `venueMatches`, `onePerson`, `clothesUnchanged`,
`feetGrounded`, `lightingMatches` and `noTextOrLogos`. The face match (YuNet and SFace) compares his face with
the approved avatar.

A miss tries again in this order, then stops:

1. the other plate, same engine;
2. the other engine (the first plate);
3. stop with `scene_not_made`.

A try that can't be made is skipped: IC-Light without a plate, or when the scene draws the shoes. A wrong
piece isn't the scene's fault: that piece is put on again, and the scene after it keeps its plate and uses no try.

## Failure handling

- Retry by cause:
  - Bad luck (feet cut off, odd hands): rerun that stage.
  - An input problem (no face, face doesn't match): ask for a new photo.
  - Provider trouble: retry with backoff, then move to the next model in the config list.
- Map provider errors by HTTP status first. Google's 429 message mentions "billing", so matching on that word turns every rate limit into a permanent error. Only `limit: 0` means there's no quota. A 404 means the model was retired or renamed.
- Log one line per stage: job id, stage, outcome, status, time, cost and check scores. Never pictures.
