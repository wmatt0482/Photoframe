-- Named invite codes, "added by" on photos, and a per-IP count of failed
-- sign-ins. Additive only: existing photos keep working and get no added_by.

-- One row per person the owner has handed a code to. The code itself is
-- never stored, only its SHA-256 (hex), so reading the database does not
-- reveal anyone's code.
CREATE TABLE people (
  id              TEXT PRIMARY KEY,         -- 128 random bits, hex
  name            TEXT NOT NULL,
  code_hash       TEXT NOT NULL UNIQUE,     -- SHA-256 of the normalised code
  created_at      INTEGER NOT NULL,
  code_created_at INTEGER NOT NULL,         -- changes when the code is reissued
  last_used_at    INTEGER,                  -- updated at most once an hour
  revoked         INTEGER NOT NULL DEFAULT 0
);

-- Who added the photo: the person's name, or 'Owner'. NULL for photos added
-- before this migration.
ALTER TABLE photos ADD COLUMN added_by TEXT;

-- Failed sign-in attempts per client IP within the current window.
CREATE TABLE auth_failures (
  ip           TEXT PRIMARY KEY,
  count        INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);
