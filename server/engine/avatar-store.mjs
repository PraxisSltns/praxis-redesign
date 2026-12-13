/**
 * His approved avatar, kept encrypted (docs/ai-engine.md: "stored encrypted in his account, only he can
 * open it, and he can delete it"). This is the only place a picture of him is ever kept.
 *
 * Envelope encryption, in the gateway:
 *   - each avatar gets its own random 256-bit data key, and the picture is sealed with it (AES-256-GCM);
 *   - the data key is sealed in turn by the master key, AVATAR_STORE_KEY (32 bytes, base64), which is only
 *     ever in the environment; the row keeps the sealed data key and the master key's id;
 *   - both seals are bound to the owner and the avatar's id (GCM's additional data), so a sealed picture
 *     moved to another account's row, or another row, doesn't open.
 * Only the sealed bytes reach the bucket, put with no-store; the row (server/db/migrations/
 * 1762200000800_avatars.sql) never holds the picture, his photo or his weight.
 *
 * One live avatar per account: approving a new one replaces the old one, and the old object is deleted.
 *
 * Where it is kept: the Postgres table and the private bucket, when DATABASE_URL and S3_BUCKET are set.
 * In stand-in mode with neither (a developer's machine), it is kept in this process's memory only, still
 * sealed, under a key made at start-up, and gone when the process stops.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { db } from "../db.mjs";
import { storage } from "../storage.mjs";
import { engineMode } from "./config.mjs";

export const AVATAR_PREFIX = "avatars/";
const MAGIC = Buffer.from("PXA1");
const IV = 12;
const TAG = 16;

/** The master key from the environment: { id, key }, or null when unset. A malformed key throws. */
export function masterKey(env = process.env) {
  const raw = String(env.AVATAR_STORE_KEY ?? "").trim();
  if (!raw) return null;
  const key = Buffer.from(raw, "base64");
  if (key.length !== 32) throw new Error("AVATAR_STORE_KEY must be 32 bytes, base64 encoded (openssl rand -base64 32)");
  const id = String(env.AVATAR_STORE_KEY_ID ?? "").trim() || "k1";
  return { id, key };
}

/** AES-256-GCM: iv, tag, then the sealed bytes. */
export function seal(key, plain, aad) {
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", key, iv);
  c.setAAD(Buffer.from(aad));
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}

/** Opens what `seal` made; throws when the key, the bytes or the bound owner and id don't match. */
export function unseal(key, sealed, aad) {
  const d = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, IV));
  d.setAAD(Buffer.from(aad));
  d.setAuthTag(sealed.subarray(IV, IV + TAG));
  return Buffer.concat([d.update(sealed.subarray(IV + TAG)), d.final()]);
}

const bound = (owner, avatarId) => `praxis-avatar:${owner}:${avatarId}`;
/** The bucket key: the owner only as a hash, so the bucket's listing names no account. */
const objectKeyFor = (owner, avatarId) => `${AVATAR_PREFIX}${createHash("sha256").update(String(owner)).digest("hex").slice(0, 32)}/${avatarId}.bin`;

/** What the page and the export may see of a row: never the keys. */
const metaOf = (row) =>
  row && {
    avatarId: row.avatar_id,
    build: row.build_class,
    stature: row.height_band,
    buildFrom: row.build_from,
    source: row.source,
    consentVersion: row.consent_version,
    approvedAt: new Date(row.approved_at).toISOString(),
  };

/**
 * The store over `objects` (put, getBytes, delete) and `rows` (get, replace, remove). `keys` is the master
 * key ({ id, key }) and any older ones by id, to open avatars sealed before a key change.
 */
export function createAvatarStore({ objects, rows, key, oldKeys = {}, now = () => new Date(), newId = () => `av_${randomUUID()}` }) {
  if (!objects || !rows || !key) throw new Error("an avatar store needs objects, rows and a key");
  const keyFor = (id) => (id === key.id ? key.key : oldKeys[id] ?? null);

  return {
    /** Seals and keeps his approved avatar, replacing any earlier one. Answers what the page may see. */
    async save(owner, { picture, contentType = "image/jpeg", build, stature, buildFrom = "picked", source = "drawn", consentVersion }) {
      if (!owner) throw new Error("an avatar needs an owner");
      if (!Buffer.isBuffer(picture) || !picture.length) throw new Error("an avatar needs a picture");
      const avatarId = newId();
      const dataKey = randomBytes(32);
      const aad = bound(owner, avatarId);
      const objectKey = objectKeyFor(owner, avatarId);
      await objects.put(objectKey, Buffer.concat([MAGIC, seal(dataKey, picture, aad)]), "application/octet-stream", { personal: true });
      const at = now();
      const row = {
        avatar_id: avatarId,
        owner_user_id: owner,
        build_class: build,
        height_band: stature,
        build_from: buildFrom,
        source,
        object_key: objectKey,
        wrapped_key: seal(key.key, dataKey, aad).toString("base64"),
        key_id: key.id,
        content_type: contentType,
        consent_version: consentVersion,
        created_at: at,
        approved_at: at,
      };
      dataKey.fill(0);
      let previous;
      try {
        previous = await rows.replace(row);
      } catch (e) {
        await objects.delete(objectKey).catch(() => undefined);
        throw e;
      }
      for (const old of previous) await objects.delete(old.object_key).catch(() => undefined);
      return metaOf(row);
    },

    /** What is kept about his avatar (no picture), or null. */
    async meta(owner) {
      return metaOf(await rows.get(owner));
    },

    /** His avatar's picture, opened, or null. Only ever for the owner's own session. */
    async open(owner) {
      const row = await rows.get(owner);
      if (!row) return null;
      const sealed = await objects.getBytes(row.object_key);
      if (!sealed || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("the avatar's sealed picture is missing");
      const master = keyFor(row.key_id);
      if (!master) throw new Error(`no master key ${row.key_id} to open this avatar`);
      const aad = bound(owner, row.avatar_id);
      const dataKey = unseal(master, Buffer.from(row.wrapped_key, "base64"), aad);
      try {
        return { bytes: unseal(dataKey, sealed.subarray(MAGIC.length), aad), contentType: row.content_type, meta: metaOf(row) };
      } finally {
        dataKey.fill(0);
      }
    },

    /** Deletes his avatar: the row, then the sealed picture. True when there was one. */
    async remove(owner) {
      const gone = await rows.remove(owner);
      for (const row of gone) await objects.delete(row.object_key);
      return gone.length > 0;
    },
  };
}

/* ------------------------------------------------------------ where rows and objects live */

/** Rows in Postgres. `replace` also records his avatar consent in the consents table. */
export function pgAvatarRows(pool) {
  return {
    async get(owner) {
      const { rows } = await pool.query("SELECT * FROM avatars WHERE owner_user_id = $1", [owner]);
      return rows[0] ?? null;
    },
    async replace(row) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: previous } = await client.query("DELETE FROM avatars WHERE owner_user_id = $1 RETURNING object_key", [row.owner_user_id]);
        await client.query(
          `INSERT INTO avatars (avatar_id, owner_user_id, build_class, height_band, build_from, source, object_key, wrapped_key, key_id, content_type, consent_version, created_at, approved_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
          [row.avatar_id, row.owner_user_id, row.build_class, row.height_band, row.build_from, row.source, row.object_key, row.wrapped_key, row.key_id, row.content_type, row.consent_version, row.created_at, row.approved_at],
        );
        await client.query(
          `INSERT INTO consents (consent_id, owner_user_id, owner_anonymous_session_id, category, version, granted_at)
           SELECT $1, $2, $3, 'avatar', $4, $5
           WHERE NOT EXISTS (SELECT 1 FROM consents WHERE owner_user_id = $2 AND category = 'avatar' AND version = $4 AND withdrawn_at IS NULL)`,
          [`consent_${randomBytes(12).toString("hex")}`, row.owner_user_id, `account_${row.owner_user_id}`, row.consent_version, row.approved_at],
        );
        await client.query("COMMIT");
        return previous;
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    async remove(owner) {
      const { rows } = await pool.query("DELETE FROM avatars WHERE owner_user_id = $1 RETURNING object_key", [owner]);
      return rows;
    },
  };
}

/** Rows in this process's memory (tests, and stand-in mode with no database). */
export function memoryAvatarRows() {
  const rows = new Map();
  return {
    async get(owner) {
      return rows.get(owner) ?? null;
    },
    async replace(row) {
      const previous = rows.has(row.owner_user_id) ? [rows.get(row.owner_user_id)] : [];
      rows.set(row.owner_user_id, row);
      return previous;
    },
    async remove(owner) {
      const row = rows.get(owner);
      rows.delete(owner);
      return row ? [row] : [];
    },
    size: () => rows.size,
  };
}

/** Objects in this process's memory: sealed bytes only, never written to disk. */
export function memoryObjects() {
  const objects = new Map();
  return {
    async put(key, body) {
      objects.set(key, Buffer.from(body));
    },
    async getBytes(key) {
      return objects.get(key) ?? null;
    },
    async delete(key) {
      objects.delete(key);
    },
    async list(prefix) {
      return [...objects.keys()].filter((k) => k.startsWith(prefix));
    },
    size: () => objects.size,
  };
}

/* ------------------------------------------------------------ the process's store */

let shared;
/**
 * The process's avatar store: { store, durable }, or null when it can't be kept safely here:
 *   - Postgres and the bucket, with AVATAR_STORE_KEY: durable;
 *   - stand-in mode with no database and no bucket: in memory, under a key made now (gone on restart);
 *   - anything else (real mode without the key, the database or the bucket): null, and approving answers 503.
 */
export function avatarStore(env = process.env) {
  if (shared !== undefined) return shared;
  const pool = db();
  const bucket = storage();
  const key = masterKey(env);
  if (pool && bucket && key) shared = { store: createAvatarStore({ objects: bucket, rows: pgAvatarRows(pool), key }), durable: true };
  else if (engineMode(env) === "standin" && !pool && !bucket) shared = { store: createAvatarStore({ objects: memoryObjects(), rows: memoryAvatarRows(), key: key ?? { id: "memory", key: randomBytes(32) } }), durable: false };
  else shared = null;
  return shared;
}
