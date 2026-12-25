-- Wrong passwords per short link. At the limit the short link stops working, the full link does not.
ALTER TABLE pastes ADD COLUMN failed_attempts INTEGER NOT NULL DEFAULT 0;
-- How the password proof was derived. The browser needs to know, so that it never sends a PBKDF2 proof
-- for an Argon2id link. Short links created before Argon2id went live used PBKDF2.
ALTER TABLE pastes ADD COLUMN kdf TEXT NOT NULL DEFAULT 'argon2id' CHECK (kdf IN ('argon2id', 'pbkdf2'));
UPDATE pastes SET kdf = 'pbkdf2' WHERE short_code IS NOT NULL AND created < CAST(strftime('%s', '2026-12-25 09:14:51') AS INTEGER) * 1000;
