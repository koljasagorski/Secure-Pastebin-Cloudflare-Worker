# Security model

This is a small, unaudited browser-encrypted paste service. Security fixes and tests reduce specific risks; they do not establish that the application is safe for every threat model.

## What the design protects

- Message plaintext and passwords are encrypted/processed with Web Crypto on the client. The server receives an authenticated AES-256-GCM envelope, never the decryption key or password through application requests.
- A database-only disclosure exposes ciphertext, metadata, and read-token hashes. It does not disclose the random decryption key or password salt from the fragment. A short link is the exception: the database holds its password salt and a hash of the password proof, so whoever has the database can try to guess that password offline. Ciphertext length still reveals approximate message length.
- Each new message requires an independent 256-bit read token. Only its SHA-256 digest is stored. Retrieval authorization and the deletion or counting of a retrieval occur in the same atomic database statement.
- An ID copied from a request URL cannot by itself read or consume a newly created message. Missing/wrong tokens and nonexistent IDs get the same generic 404 response. The server does receive the read token on authorized retrieval; it is not an encryption secret.
- Expiration is enforced before returning any message. A message is returned at most as often as its sender chose, also for concurrent requests.
- Files are encrypted in chunks that cannot be reordered, repeated, left out, or cut off without decryption failing. Nothing of a file is offered for saving before all of its chunks have been authenticated.
- An answer to a request can be decrypted only with the private key in the requester's link. The public key is not sent to the server either, so the server cannot replace an answer with one of its own. The first answer cannot be overwritten.
- The page contains the hashes of all scripts and of the style sheet. Anyone can compare the served files with a build of the public source; a GitHub workflow does so every day.
- Strict CSP, Trusted Types where supported, origin checks, cross-origin isolation, HTTPS, size limits, and rate limits provide additional protection against injection, browser isolation failures, and casual abuse. The application does not execute pasted HTML or JavaScript.
- A message is shown as literal text, or as formatted text if its sender chose Markdown. The Markdown renderer creates a fixed set of elements and never parses HTML. It loads no images or other content, accepts only `http`, `https`, and `mailto` links, and limits nesting and table width so that a message cannot make the page hang.

## What it does not protect

- A malicious or compromised operator, deployment credential, GitHub account, hosting platform, or dependency used during a build could replace the browser code and capture secrets. The daily comparison with the source can reveal such a change, but not one that only selected visitors receive. For that threat model, use an independently verified encryption client and share only its ciphertext here.
- A compromised browser/device or privileged extension can read secrets. Clearing fields/history is best effort, not guaranteed memory erasure.
- Anyone who obtains a complete non-password link can decrypt it. With a password-protected link and ciphertext, attackers can attempt offline guessing. Use a long unique passphrase and a separate channel to share it.
- Anyone with the ID and read token can consume a one-time message before its intended recipient, even without the password. Burn happens before decryption, so interrupted delivery may make the message unrecoverable. The same applies to the last retrieval of a message that can be opened several times.
- A Markdown message can link to any website, and its text can claim anything. The host or mail address after a link shows where it leads, unless the link is written as that address itself. Look-alike letters, characters that reverse the reading direction, and long or blank link texts cannot hide it, and additional recipients are removed from mail links.
- Anyone who obtains the link of a request can answer it, and only the first answer counts. An answer does not prove who wrote it. Anyone who obtains the requester's private link can read the answer.
- A file name comes from the sender. The command line tool replaces path separators and control characters and never overwrites files, but it does not check what a file contains.
- Recipients can copy plaintext. Expiration/deletion cannot recall previously downloaded data. Cloudflare D1 Time Travel and other provider backups may retain encrypted copies.
- Old v2 messages do not have a read token. They remain compatible and retain their original ID-only retrieval behavior until expiration. Newly created messages always require a token.
- A short link stops working after ten wrong passwords in a row. Anyone who knows its code can trigger that on purpose; the full link keeps working.
- The provider can see network metadata. Local rate limiting is approximate and per Cloudflare location, so distributed abuse remains possible. Daily limits for all uploads together bound storage and its cost. Someone can use them up on purpose, which blocks new messages until the next UTC day but never affects existing ones.

## Implementation references

- AES-GCM: 256-bit key, fresh 96-bit IV, 128-bit authentication tag. Random-key messages use a new key per message.
- Files: STREAM construction over AES-256-GCM with chunks of 8 MiB (including the tag). Nonce: 7 random bytes, 32-bit big-endian position, 1 byte that marks the last chunk. Associated data: `paste-files-v3`.
- Requests: X25519 with a fresh key pair per answer, HKDF-SHA-256 with an empty salt and `paste-request-v1`, the sender's and the receiver's public key as info, then AES-256-GCM with a random 96-bit IV. Public keys that lead to an all-zero secret are refused.
- Password mode: Argon2id (RFC 9106; 64 MiB, 3 passes, 1 lane) with a fresh 128-bit salt, then HKDF-SHA-256 to separate the AES key from the short-link proof; minimum 12 characters. Links created before 2026-12-25 use PBKDF2-HMAC-SHA-256 with 600,000 iterations and still open until they expire. A minimum length alone does not guarantee a strong password.
- Read authorization: independent random 256-bit token, SHA-256 digest at rest, new versioned fragments. No custom encryption algorithm or cipher layering.
- Automatic deployment runs type checks and regression tests before migrations and publication. Changes to build credentials or the GitHub integration are managed in Cloudflare, outside this repository.

## Reporting

Private vulnerability reporting is enabled on this repository. Use **[Security → Report a vulnerability](https://github.com/koljasagorski/Secure-Pastebin-Cloudflare-Worker/security)**. Avoid publishing active share links, passwords, credentials, or a working exploit against production in public issues. For forks without private reporting, open an issue requesting a private contact without disclosing the vulnerability details. Maintainers should reproduce reports using synthetic messages and add a regression test with each fix.
