-- His approved avatar (server/engine/avatar-store.mjs, docs/ai-engine.md). One live avatar per account.
--
-- The picture itself is never in the database: it is in the private bucket, encrypted (AES-256-GCM) with a
-- key made for that picture alone. That key is kept here only wrapped (encrypted) by the master key from
-- AVATAR_STORE_KEY, which is never in the database or the bucket. Only the gateway, for the owner's own
-- session, ever opens it.
--
-- What is kept beside it: the build class and height band it was drawn for, whether the build was his pick
-- or worked out from his weight, and the consent wording he agreed to. Never his weight, never his photo.
-- Deleting the avatar removes the bucket object and the row; deleting the account removes both too
-- (controls.mjs removes the objects, which the cascade can't reach).

-- Up Migration
CREATE TABLE avatars (
  avatar_id        text PRIMARY KEY,
  owner_user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
  build_class      text NOT NULL,
  height_band      text NOT NULL,
  build_from       text NOT NULL CHECK (build_from IN ('picked', 'weight')),
  source           text NOT NULL CHECK (source IN ('drawn', 'photo')),
  object_key       text NOT NULL,
  wrapped_key      text NOT NULL,
  key_id           text NOT NULL,
  content_type     text NOT NULL,
  consent_version  text NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  approved_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX avatars_one_per_owner ON avatars (owner_user_id);

-- Down Migration
DROP TABLE avatars;
