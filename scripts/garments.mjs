/**
 * Makes library and retailer pieces try-on ready, in a batch (server/engine/garments.mjs): Gemini checks each
 * piece's photo, FASHN Background Remove cuts out the ones that pass, and the check and cut-out are kept with
 * the piece (garment-store.mjs). Pieces already checked are skipped (--again checks them again).
 *
 *   node scripts/garments.mjs library            a dry run against an in-process stand-in: nothing leaves the
 *   node scripts/garments.mjs retail             machine, nothing is paid, nothing is kept
 *   AI_ENGINE=real ALLOW_BILLABLE_IMAGES=true \
 *   node --env-file=.env scripts/garments.mjs library --real --max-usd 4
 *                                                the real thing: needs DATABASE_URL and S3_BUCKET, and a spend
 *                                                limit; it stops before a piece that could pass it (about $0.10
 *                                                a piece held: $0.003 for the check, $0.075 for the cut-out)
 *   --retailer <id>   only that retailer's products       --limit <n>   at most n pieces
 */
import { createAdapters } from "../server/engine/adapters.mjs";
import { engineMode } from "../server/engine/config.mjs";
import { createGarmentStore, memoryGarmentRows, pgGarmentRows } from "../server/engine/garment-store.mjs";
import { libraryPieces, prepareBatch } from "../server/engine/garments.mjs";
import { memoryObjects } from "../server/engine/avatar-store.mjs";
import { referencePhoto } from "../server/providers/gemini-image.mjs";
import { createImageFetcher } from "../server/catalogue/process.mjs";
import { db, closeDb } from "../server/db.mjs";
import { storage } from "../server/storage.mjs";
import { createStandin } from "./tryon-standin.mjs";

/** The library's pieces as a batch: each photo is its crop of the library photograph. */
export const libraryBatch = () =>
  libraryPieces().map((p) => ({ source: "reference", pieceId: p.id, expect: p.slot, photo: () => referencePhoto({ file: p.src, region: p.region }) }));

/** A retailer's products not yet checked, as a batch: each photo is the product's first. */
export async function retailBatch(pool, { retailerId = null, again = false, fetchImage = createImageFetcher() } = {}) {
  const { rows } = await pool.query(
    `SELECT p.product_id, p.slot, p.images->>0 AS image FROM products p
     WHERE p.removed_at IS NULL AND p.slot IN ('top', 'bottom', 'shoes') AND jsonb_array_length(p.images) > 0
       AND ($1::text IS NULL OR p.retailer_id = $1)
       AND ($2 OR NOT EXISTS (SELECT 1 FROM garment_checks g WHERE g.source = 'retail' AND g.owner_key = '' AND g.piece_id = p.product_id))
     ORDER BY p.product_id`,
    [retailerId, again],
  );
  return rows.map((r) => ({ source: "retail", pieceId: r.product_id, expect: r.slot, photo: async () => (await fetchImage(r.image)).bytes }));
}

function args(argv) {
  const out = { what: argv[0], real: false, maxUsd: 0, again: false, retailerId: null, limit: Infinity };
  for (let i = 1; i < argv.length; i += 1) {
    if (argv[i] === "--real") out.real = true;
    else if (argv[i] === "--again") out.again = true;
    else if (argv[i] === "--max-usd") out.maxUsd = Number(argv[(i += 1)]);
    else if (argv[i] === "--retailer") out.retailerId = argv[(i += 1)];
    else if (argv[i] === "--limit") out.limit = Number(argv[(i += 1)]);
  }
  return out;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const a = args(process.argv.slice(2));
  if (!["library", "retail"].includes(a.what)) throw new Error("say which: library or retail");
  const real = a.real && engineMode() === "real";
  if (a.real && !real) throw new Error("--real needs AI_ENGINE=real (and ALLOW_BILLABLE_IMAGES=true, GEMINI_API_KEY and FASHN_API_KEY)");
  if (real && !(a.maxUsd > 0)) throw new Error("--real needs --max-usd, the most this run may spend");
  const pool = db();
  if (real && (!pool || !storage())) throw new Error("--real needs DATABASE_URL and S3_BUCKET, to keep the cut-outs");
  if (a.what === "retail" && !pool) throw new Error("retail needs DATABASE_URL, to read the products");

  let standin = null;
  let env = process.env;
  if (!real) {
    standin = createStandin({ mode: "pass" });
    await new Promise((r) => standin.server.listen(0, "127.0.0.1", r));
    env = { ...process.env, AI_ENGINE: "standin", AI_ENGINE_STANDIN_URL: `http://127.0.0.1:${standin.server.address().port}` };
  }
  // The dry run keeps nothing: its store is in memory and goes when this stops.
  const store = real ? createGarmentStore({ objects: storage(), rows: pgGarmentRows(pool) }) : createGarmentStore({ objects: memoryObjects(), rows: memoryGarmentRows() });
  const pieces = (a.what === "library" ? libraryBatch() : await retailBatch(pool, { retailerId: a.retailerId, again: a.again })).slice(0, a.limit);
  console.log(real ? `real: ${pieces.length} ${a.what} pieces, up to $${a.maxUsd}` : `dry run against the stand-in: ${pieces.length} ${a.what} pieces; nothing is sent, paid or kept`);
  const report = await prepareBatch(pieces, { adapters: createAdapters({ env }), store, maxUsd: real ? a.maxUsd : Infinity, again: a.again, log: console.log });
  console.log(`${report.ready.length} ready, ${report.failed.length} not ready, ${report.skipped} already checked, ${report.errors.length} errors; $${report.spentUsd} ${real ? "spent" : "(stand-in, nothing paid)"}`);
  standin?.server.close();
  await closeDb();
}
