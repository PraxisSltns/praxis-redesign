/**
 * Where a piece's try-on check and cut-out are kept (server/db/migrations/1762200000900_garment-checks.sql).
 *
 *   library and retailer pieces  the cut-out in the private bucket (garments/<source>/<id>.png), a catalogue
 *                                picture served only through the gateway; its check in garment_checks
 *   his wardrobe pieces          the cut-out sealed like his avatar (avatar-store.mjs: a key of its own,
 *                                wrapped by AVATAR_STORE_KEY, bound to him and the piece), never in clear;
 *                                his original photo is never kept
 *
 * A check that failed keeps its reason and no cut-out. Checking a piece again replaces the last check.
 */
import { createHash, randomBytes } from "node:crypto";
import { db } from "../db.mjs";
import { storage } from "../storage.mjs";
import { masterKey, memoryObjects, seal, unseal } from "./avatar-store.mjs";
import { engineMode } from "./config.mjs";

export const GARMENT_PREFIX = "garments/";
const MAGIC = Buffer.from("PXG1");
const bound = (owner, pieceId) => `praxis-wardrobe:${owner}:${pieceId}`;
const hashed = (s) => createHash("sha256").update(String(s)).digest("hex").slice(0, 32);
const keyFor = (source, pieceId, owner) =>
  source === "wardrobe" ? `${GARMENT_PREFIX}wardrobe/${hashed(owner)}/${hashed(pieceId)}.bin` : `${GARMENT_PREFIX}${source}/${encodeURIComponent(pieceId)}.png`;

/** What the page, the recommender and the export may see of a check: never a key. */
export const detailsOf = (row) =>
  row && {
    source: row.source,
    pieceId: row.piece_id,
    ready: Boolean(row.tryon_ready),
    slot: row.slot ?? null,
    layer: row.layer ?? null,
    photoType: row.photo_type ?? null,
    quality: row.quality ?? {},
    reason: row.reason ?? null,
    checkedAt: new Date(row.checked_at).toISOString(),
  };

/**
 * The store over `objects` (put, getBytes, delete) and `rows` (get, put, remove, ready, forOwner). `key` is
 * the master key ({ id, key }), needed only for wardrobe pieces.
 */
export function createGarmentStore({ objects, rows, key = null, now = () => new Date() }) {
  if (!objects || !rows) throw new Error("a garment store needs objects and rows");

  async function save({ source, pieceId, owner = "", check, cutout = null }) {
    if (!["reference", "retail", "wardrobe"].includes(source)) throw new Error(`unknown source ${source}`);
    if (source === "wardrobe" && !owner) throw new Error("a wardrobe piece needs its owner");
    if (check.ready && !Buffer.isBuffer(cutout)) throw new Error("a ready piece needs its cut-out");
    const previous = await rows.get(source, pieceId, owner);
    let cutoutKey = null;
    let wrapped = null;
    if (check.ready) {
      cutoutKey = keyFor(source, pieceId, owner);
      if (source === "wardrobe") {
        if (!key) throw new Error("a wardrobe cut-out needs AVATAR_STORE_KEY");
        const dataKey = randomBytes(32);
        const aad = bound(owner, pieceId);
        await objects.put(cutoutKey, Buffer.concat([MAGIC, seal(dataKey, cutout, aad)]), "application/octet-stream", { personal: true });
        wrapped = seal(key.key, dataKey, aad).toString("base64");
        dataKey.fill(0);
      } else {
        await objects.put(cutoutKey, cutout, "image/png");
      }
    }
    const row = {
      source,
      piece_id: pieceId,
      owner_key: source === "wardrobe" ? owner : "",
      owner_user_id: source === "wardrobe" ? owner : null,
      tryon_ready: Boolean(check.ready),
      slot: check.slot ?? null,
      layer: check.layer ?? null,
      photo_type: check.photoType ?? null,
      quality: check.quality ?? {},
      reason: check.ready ? null : check.reason ?? "unknown",
      cutout_key: cutoutKey,
      wrapped_key: wrapped,
      key_id: wrapped ? key.id : null,
      checked_at: now(),
    };
    await rows.put(row);
    // A failed check after a passed one: the old cut-out goes.
    if (previous?.cutout_key && previous.cutout_key !== cutoutKey) await objects.delete(previous.cutout_key).catch(() => undefined);
    return detailsOf(row);
  }

  return {
    save,

    /** A check's details, or null when the piece hasn't been checked. */
    async details(source, pieceId, owner = "") {
      return detailsOf(await rows.get(source, pieceId, source === "wardrobe" ? owner : ""));
    },

    /** The ids of the try-on-ready pieces of one source (library or retail), for the recommender. */
    async readyIds(source) {
      return rows.ready(source);
    },

    /** His wardrobe pieces' checks (no pictures). */
    async wardrobe(owner) {
      return (await rows.forOwner(owner)).map(detailsOf);
    },

    /** A ready piece's cut-out (the try-on reads it): opened for its owner only when it's his. */
    async cutout(source, pieceId, owner = "") {
      const row = await rows.get(source, pieceId, source === "wardrobe" ? owner : "");
      if (!row?.tryon_ready || !row.cutout_key) return null;
      const bytes = await objects.getBytes(row.cutout_key);
      if (!bytes) return null;
      if (source !== "wardrobe") return bytes;
      if (!key || row.key_id !== key.id) throw new Error("no master key to open this cut-out");
      if (!bytes.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("the sealed cut-out is unreadable");
      const aad = bound(owner, pieceId);
      const dataKey = unseal(key.key, Buffer.from(row.wrapped_key, "base64"), aad);
      try {
        return unseal(dataKey, bytes.subarray(MAGIC.length), aad);
      } finally {
        dataKey.fill(0);
      }
    },

    /** Removes one of his pieces' check and cut-out (he deleted the piece). */
    async removeWardrobe(owner, pieceId) {
      const row = await rows.remove("wardrobe", pieceId, owner);
      if (row?.cutout_key) await objects.delete(row.cutout_key);
      return Boolean(row);
    },
  };
}

/* ------------------------------------------------------------ rows */

export function pgGarmentRows(pool) {
  return {
    async get(source, pieceId, owner) {
      const { rows } = await pool.query("SELECT * FROM garment_checks WHERE source = $1 AND owner_key = $2 AND piece_id = $3", [source, source === "wardrobe" ? owner : "", pieceId]);
      return rows[0] ?? null;
    },
    async put(r) {
      await pool.query(
        `INSERT INTO garment_checks (source, piece_id, owner_key, owner_user_id, tryon_ready, slot, layer, photo_type, quality, reason, cutout_key, wrapped_key, key_id, checked_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14)
         ON CONFLICT (source, owner_key, piece_id) DO UPDATE SET tryon_ready = EXCLUDED.tryon_ready, slot = EXCLUDED.slot, layer = EXCLUDED.layer,
           photo_type = EXCLUDED.photo_type, quality = EXCLUDED.quality, reason = EXCLUDED.reason, cutout_key = EXCLUDED.cutout_key,
           wrapped_key = EXCLUDED.wrapped_key, key_id = EXCLUDED.key_id, checked_at = EXCLUDED.checked_at`,
        [r.source, r.piece_id, r.owner_key, r.owner_user_id, r.tryon_ready, r.slot, r.layer, r.photo_type, JSON.stringify(r.quality), r.reason, r.cutout_key, r.wrapped_key, r.key_id, r.checked_at],
      );
    },
    async remove(source, pieceId, owner) {
      const { rows } = await pool.query("DELETE FROM garment_checks WHERE source = $1 AND owner_key = $2 AND piece_id = $3 RETURNING cutout_key", [source, owner, pieceId]);
      return rows[0] ?? null;
    },
    async ready(source) {
      const { rows } = await pool.query("SELECT piece_id FROM garment_checks WHERE source = $1 AND owner_key = '' AND tryon_ready ORDER BY piece_id", [source]);
      return rows.map((r) => r.piece_id);
    },
    async forOwner(owner) {
      const { rows } = await pool.query("SELECT * FROM garment_checks WHERE source = 'wardrobe' AND owner_key = $1 ORDER BY checked_at DESC", [owner]);
      return rows;
    },
  };
}

export function memoryGarmentRows() {
  const rows = new Map();
  const id = (source, pieceId, owner) => `${source}\u0000${source === "wardrobe" ? owner : ""}\u0000${pieceId}`;
  return {
    async get(source, pieceId, owner) {
      return rows.get(id(source, pieceId, owner)) ?? null;
    },
    async put(r) {
      rows.set(id(r.source, r.piece_id, r.owner_key), r);
    },
    async remove(source, pieceId, owner) {
      const k = id(source, pieceId, owner);
      const r = rows.get(k) ?? null;
      rows.delete(k);
      return r;
    },
    async ready(source) {
      return [...rows.values()].filter((r) => r.source === source && r.tryon_ready).map((r) => r.piece_id).sort();
    },
    async forOwner(owner) {
      return [...rows.values()].filter((r) => r.source === "wardrobe" && r.owner_key === owner);
    },
    size: () => rows.size,
  };
}

let shared;
/**
 * The process's garment store: { store, durable }, or null. Postgres and the bucket (with AVATAR_STORE_KEY for
 * wardrobe pieces): durable. Stand-in mode with neither: memory only, under a key made now. Otherwise null.
 */
export function garmentStore(env = process.env) {
  if (shared !== undefined) return shared;
  const pool = db();
  const bucket = storage();
  const key = masterKey(env);
  if (pool && bucket) shared = { store: createGarmentStore({ objects: bucket, rows: pgGarmentRows(pool), key }), durable: true };
  else if (engineMode(env) === "standin" && !pool && !bucket) shared = { store: createGarmentStore({ objects: memoryObjects(), rows: memoryGarmentRows(), key: key ?? { id: "memory", key: randomBytes(32) } }), durable: false };
  else shared = null;
  return shared;
}
