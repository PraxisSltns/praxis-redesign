# Body templates

One standing man for each build and height band in `src/shared/body.mjs`: `<build>-<band>.jpg`, for example
`average-tall.jpg`. There are 20 in all: slim, average, athletic, broad and heavier × short, medium, tall and very_tall.

The avatar job (`server/engine/pipelines.mjs`, `templateFor`) gives Nano Banana the one matching his build and
height band, as the body shape to follow, and never its face or clothes. If a file is missing, the drawing
follows the words alone.

`scripts/body-templates.mjs` makes them once, from words alone (they are not customers), into `review/`.
Review them, move the good ones here, and delete `review/`. They are served to no one: only the server reads them.
