-- How often a message can still be opened, if the sender allowed more than one retrieval. NULL means that
-- burn_after_read alone decides. The last remaining retrieval sets burn_after_read, so it deletes the row.
ALTER TABLE pastes ADD COLUMN reads_left INTEGER;
-- Bytes accepted per UTC day, to limit what storage can cost.
CREATE TABLE IF NOT EXISTS usage (day INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('text', 'file')), bytes INTEGER NOT NULL, PRIMARY KEY (day, kind));
-- Large files arrive in parts. The paste itself is created when all of them are there. `finishing` lets only one request do that.
CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY NOT NULL, upload_id TEXT NOT NULL, size INTEGER NOT NULL, iv TEXT NOT NULL, options TEXT NOT NULL, created INTEGER NOT NULL, finishing INTEGER NOT NULL DEFAULT 0);
-- File downloads in progress. The stored file is deleted only after the last of them has finished. AUTOINCREMENT never gives
-- a number to a second download, so one that ends very late cannot remove the row of another.
CREATE TABLE IF NOT EXISTS downloads (n INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, until INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS downloads_id ON downloads (id);
-- Requests for a secret. The answer is the link of a message, encrypted for whoever asked.
CREATE TABLE IF NOT EXISTS requests (id TEXT PRIMARY KEY NOT NULL, created INTEGER NOT NULL, expires_at INTEGER NOT NULL, read_token_hash TEXT NOT NULL, answer TEXT);
CREATE INDEX IF NOT EXISTS requests_expiry ON requests (expires_at);
