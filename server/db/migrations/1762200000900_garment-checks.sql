-- Whether a piece is try-on ready (server/engine/garments.mjs, docs/ai-engine.md "Garment pipeline"), for
-- the three kinds of piece: a Praxis library piece (piece_id is its reference id, ref_<outfit>_<part>), a
-- retailer's product (piece_id is products.product_id) and one of his wardrobe pieces (piece_id is
-- wardrobe_items.wardrobe_item_id, with its owner).
--
-- What the check found: the slot and layer, flat-lay or on-model, the three quality answers (sharp, whole,
-- one piece) and, when it failed, the reason code. A piece that passed has a cut-out (FASHN Background
-- Remove) in the private bucket, at cutout_key:
--   - library and retailer cut-outs are catalogue pictures, served only through the gateway;
--   - his wardrobe cut-outs are sealed (AES-256-GCM) with a key of their own, kept here only wrapped by
--     AVATAR_STORE_KEY, and bound to their owner, like the avatar. His original photo is never kept.
-- Deleting the account removes his rows (the cascade) and controls.mjs removes their bucket objects.

-- Up Migration
CREATE TABLE garment_checks (
  source         text NOT NULL CHECK (source IN ('reference', 'retail', 'wardrobe')),
  piece_id       text NOT NULL,
  -- '' for library and retailer pieces; the account for wardrobe pieces.
  owner_key      text NOT NULL DEFAULT '',
  owner_user_id  text REFERENCES users (user_id) ON DELETE CASCADE,
  tryon_ready    boolean NOT NULL,
  slot           text CHECK (slot IN ('top', 'bottom', 'shoes')),
  layer          text CHECK (layer IN ('outer', 'base')),
  photo_type     text CHECK (photo_type IN ('flat-lay', 'on-model')),
  quality        jsonb NOT NULL DEFAULT '{}'::jsonb,
  reason         text,
  cutout_key     text,
  wrapped_key    text,
  key_id         text,
  checked_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (source, owner_key, piece_id),
  CHECK ((source = 'wardrobe') = (owner_key <> '')),
  CHECK (NOT tryon_ready OR cutout_key IS NOT NULL)
);
CREATE INDEX garment_checks_owner ON garment_checks (owner_user_id) WHERE owner_user_id IS NOT NULL;

-- Down Migration
DROP TABLE garment_checks;
