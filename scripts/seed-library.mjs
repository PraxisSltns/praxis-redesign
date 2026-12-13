/**
 * Marks the library's pieces try-on ready from their own photo crops, with no quality check and no paid call:
 * a stop-gap for a server that hasn't had the real garment batch (scripts/garments.mjs library, Gemini and
 * FASHN). Pieces already ready are left alone. These are catalogue photos, never a customer's.
 *
 *   node --env-file=.env scripts/seed-library.mjs        once, against the database and bucket in .env
 *   SEED_LIBRARY_FROM_CROPS=true                         the server runs it itself at start (server/index.mjs),
 *                                                        for a host whose database only it can reach
 */
import { garmentStore } from "../server/engine/garment-store.mjs";
import { libraryPieces } from "../server/engine/garments.mjs";
import { referencePhoto } from "../server/providers/gemini-image.mjs";

/** Answers how many pieces it marked ready, or null when there is no durable store to keep them in. */
export async function seedLibraryFromCrops({ log = console.log } = {}) {
  const g = garmentStore();
  if (!g) {
    log("library seed: no garment store (it needs the database, the bucket and AVATAR_STORE_KEY)");
    return null;
  }
  let n = 0;
  for (const p of libraryPieces()) {
    if ((await g.store.details("reference", p.id, ""))?.ready) continue;
    const cutout = await referencePhoto({ file: p.src, region: p.region });
    await g.store.save({ source: "reference", pieceId: p.id, check: { ready: true, slot: p.slot, layer: p.layer ?? null, photoType: "on-model", quality: { sharp: true, whole: true, onePiece: true }, reason: null }, cutout });
    n += 1;
  }
  log(`library seed: ${n} pieces marked ready from their photo crops (${g.durable ? "database and bucket" : "memory"})`);
  return n;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  await seedLibraryFromCrops();
  process.exit(0);
}
