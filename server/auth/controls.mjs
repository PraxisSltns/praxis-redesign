/**
 * The account's own controls: download everything the server keeps for it, and delete it.
 *
 * Download: one JSON document with the account, every consent given and withdrawn, the sessions (dates
 * only, never a token), the sign-in links asked for (dates only), the saved looks, wardrobe pieces,
 * feedback and guest hand-overs, and what is kept about his approved avatar (its build, height band and
 * date). The avatar's picture is kept encrypted and isn't put in the export; he opens it on Your avatar.
 * No other photo is kept on the server.
 *
 * Delete: the user row goes, and with it (ON DELETE CASCADE) its consents, sessions, saved looks,
 * feedback, wardrobe pieces, hand-overs and avatar row; the sign-in links sent to its address go too. The
 * avatar's sealed picture is in the bucket, which the cascade can't reach: it is deleted after the commit. What is kept
 * afterwards is one setting, ACCOUNT_DELETION_KEEP_CONSENT_DAYS: 0 (the default) keeps nothing; above 0
 * keeps the consent history, with the address only as a SHA-256 hash, for that many days
 * (server/db/migrations/1762200000700_account-deletions.sql). The legal text decides the number.
 */
import { createHash, randomBytes } from "node:crypto";
import { storage } from "../storage.mjs";

const iso = (d) => (d ? new Date(d).toISOString() : null);
const sha256 = (s) => createHash("sha256").update(s).digest("hex");

/** Days of consent history to keep after a deletion, from the environment: a whole number, 0 to 3650. */
export function keepConsentDays(env = process.env) {
  const n = Number((env.ACCOUNT_DELETION_KEEP_CONSENT_DAYS ?? "0").trim() || "0");
  return Number.isInteger(n) && n >= 0 && n <= 3650 ? n : 0;
}

/** Removes kept consent histories whose time is up. Returns how many. */
export async function purgeExpiredDeletions(pool, now = new Date()) {
  const { rowCount } = await pool.query("DELETE FROM account_deletions WHERE keep_until <= $1", [now]);
  return rowCount;
}

export function createControls(pool, { now = () => new Date(), env = process.env, objects = undefined } = {}) {
  const bucket = () => (objects === undefined ? storage() : objects);
  return {
    /** Everything the server keeps for this account, as one document. */
    async export(user) {
      const q = async (sql) => (await pool.query(sql, [user.id])).rows;
      const [account] = await q("SELECT email, display_name, premium, created_at FROM users WHERE user_id = $1");
      const [consents, sessions, links, looks, wardrobe, feedback, claims, avatars, pieceChecks] = await Promise.all([
        q("SELECT category, version, granted_at, withdrawn_at FROM consents WHERE owner_user_id = $1 ORDER BY granted_at"),
        q("SELECT created_at, last_seen_at, expires_at, revoked_at FROM sessions WHERE user_id = $1 ORDER BY created_at"),
        pool.query("SELECT created_at, expires_at, used_at FROM sign_in_links WHERE lower(email) = lower($1) ORDER BY created_at", [user.email]).then((r) => r.rows),
        q("SELECT saved_at, occasion_label, look_snapshot FROM saved_looks WHERE owner_user_id = $1 ORDER BY saved_at"),
        q("SELECT slot, label, source, colour, added_at, updated_at FROM wardrobe_items WHERE owner_user_id = $1 ORDER BY added_at"),
        q("SELECT outfit_id, garment_id, feedback, reason, created_at FROM feedback WHERE user_id = $1 ORDER BY created_at"),
        q("SELECT claimed_at, looks_moved, looks_duplicate FROM account_claims WHERE user_id = $1 ORDER BY claimed_at"),
        q("SELECT build_class, height_band, build_from, source, consent_version, approved_at FROM avatars WHERE owner_user_id = $1"),
        q("SELECT piece_id, tryon_ready, slot, layer, photo_type, reason, checked_at FROM garment_checks WHERE owner_user_id = $1 ORDER BY checked_at"),
      ]);
      return {
        exportedAt: now().toISOString(),
        about: "Everything Praxis keeps for your account on its server. Your avatar's picture is kept encrypted and isn't included here: open it on Your avatar. No other photo is kept on the server; what is kept only in your browser is listed on Your data.",
        account: { email: account?.email ?? user.email, ...(account?.display_name ? { name: account.display_name } : {}), premium: Boolean(account?.premium), createdAt: iso(account?.created_at) },
        consents: consents.map((c) => ({ category: c.category, version: c.version, grantedAt: iso(c.granted_at), withdrawnAt: iso(c.withdrawn_at) })),
        sessions: sessions.map((s) => ({ startedAt: iso(s.created_at), lastSeenAt: iso(s.last_seen_at), expiresAt: iso(s.expires_at), endedAt: iso(s.revoked_at) })),
        signInLinks: links.map((l) => ({ sentAt: iso(l.created_at), expiresAt: iso(l.expires_at), usedAt: iso(l.used_at) })),
        savedLooks: looks.map((l) => ({ savedAt: iso(l.saved_at), occasion: l.occasion_label, look: l.look_snapshot })),
        wardrobe: wardrobe.map((w) => ({ slot: w.slot, name: w.label, source: w.source, ...(w.colour ? { colour: w.colour } : {}), addedAt: iso(w.added_at), updatedAt: iso(w.updated_at) })),
        feedback: feedback.map((f) => ({ outfitId: f.outfit_id, ...(f.garment_id ? { garmentId: f.garment_id } : {}), feedback: f.feedback, ...(f.reason ? { reason: f.reason } : {}), givenAt: iso(f.created_at) })),
        guestHandOvers: claims.map((c) => ({ at: iso(c.claimed_at), looksMoved: c.looks_moved, looksAlreadyThere: c.looks_duplicate })),
        wardrobeChecks: pieceChecks.map((c) => ({ wardrobeItemId: c.piece_id, tryOnReady: c.tryon_ready, ...(c.slot ? { slot: c.slot } : {}), ...(c.layer ? { layer: c.layer } : {}), ...(c.photo_type ? { photoType: c.photo_type } : {}), ...(c.reason ? { reason: c.reason } : {}), checkedAt: iso(c.checked_at), cutOut: c.tryon_ready ? "kept encrypted; not included in this export" : null })),
        avatar: avatars[0] ? { build: avatars[0].build_class, heightBand: avatars[0].height_band, buildFrom: avatars[0].build_from, source: avatars[0].source, consentVersion: avatars[0].consent_version, approvedAt: iso(avatars[0].approved_at), picture: "kept encrypted; not included in this export" } : null,
      };
    },

    /** Deletes the account and everything kept with it. Returns what was removed and what is kept. */
    async delete(user) {
      const days = keepConsentDays(env);
      const at = now();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const { rows: consents } = await client.query("SELECT category, version, granted_at, withdrawn_at FROM consents WHERE owner_user_id = $1 ORDER BY granted_at", [user.id]);
        if (days > 0) {
          await client.query("INSERT INTO account_deletions (deletion_id, email_sha256, deleted_at, keep_until, consents) VALUES ($1, $2, $3, $4, $5::jsonb)", [
            `del_${randomBytes(12).toString("hex")}`,
            sha256(user.email.trim().toLowerCase()),
            at,
            new Date(at.getTime() + days * 86_400_000),
            JSON.stringify(consents.map((c) => ({ category: c.category, version: c.version, grantedAt: iso(c.granted_at), withdrawnAt: iso(c.withdrawn_at) }))),
          ]);
        }
        const { rows: avatarObjects } = await client.query("SELECT object_key FROM avatars WHERE owner_user_id = $1", [user.id]);
        const { rows: pieceObjects } = await client.query("SELECT cutout_key AS object_key FROM garment_checks WHERE owner_user_id = $1 AND cutout_key IS NOT NULL", [user.id]);
        const links = await client.query("DELETE FROM sign_in_links WHERE lower(email) = lower($1)", [user.email]);
        const gone = await client.query("DELETE FROM users WHERE user_id = $1", [user.id]);
        await client.query("DELETE FROM account_deletions WHERE keep_until <= $1", [at]);
        await client.query("COMMIT");
        // The rows are gone; now the sealed pictures. A failure here leaves only ciphertext whose key went with the row.
        let pictures = 0;
        for (const { object_key: key } of [...avatarObjects, ...pieceObjects]) {
          const b = bucket();
          if (!b) break;
          await b.delete(key).then(() => (pictures += 1)).catch(() => console.log("account delete: a sealed picture wasn't removed from the bucket"));
        }
        return { deleted: gone.rowCount === 1, signInLinks: links.rowCount, keptConsentDays: days, sealedPictures: pictures };
      } catch (e) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
  };
}
