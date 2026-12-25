# Secure Pastebin

Share encrypted, expiring text at **[p.sgr.ski](https://p.sgr.ski)**.

Alternative address: [secure-pastebin.vwcampermieten.workers.dev](https://secure-pastebin.vwcampermieten.workers.dev). Use this if your DNS resolver has not picked up the custom domain yet. Share links keep the address on which they were created.

[![CI](https://github.com/koljasagorski/Secure-Pastebin-Cloudflare-Worker/actions/workflows/ci.yml/badge.svg)](https://github.com/koljasagorski/Secure-Pastebin-Cloudflare-Worker/actions/workflows/ci.yml)

A small Cloudflare Worker with browser-side encryption, optional password protection, and one-time retrieval. No account, analytics, third-party scripts, or external fonts are required. This maintained fork builds on [TheGreatAzizi's original project](https://github.com/TheGreatAzizi/Secure-Pastebin-Cloudflare-Worker).

The interface focuses on writing and sharing: a large editor, a compact settings column, and separate reading and sharing views. It adapts to small screens, supports keyboard navigation and light/dark modes, and serves its font locally.

![Paste interface with a message editor and sharing settings](docs/interface.png)

## Using it

1. Enter a message (up to **64 KiB of UTF-8 text**) and choose an expiration: 1 hour, 1 day, 1 week, or 30 days.
2. Optionally enable a password (at least 12 characters) and **Burn after reading**.
3. Select **Create private link** and send the complete link to the recipient. Share any password separately. **Suggest a passphrase** picks six random words (62 bits) in the browser from the [EFF short word list](https://www.eff.org/dice) (CC BY 3.0 US).
4. The recipient selects **Open message**, then enters the password if required.

### Files and short links

- **Files:** instead of text you can attach **up to 100 files, 100 MB in total** (the Workers request body limit, minus a little overhead for the metadata). The browser packs them into one bundle and encrypts it with AES-256-GCM; names, types, sizes, and the number of files are encrypted too. All files share one link, one expiration, and one retrieval: burn-after-reading releases the whole bundle once. The recipient can save files individually or all at once. Ciphertext is stored in **Cloudflare R2** (EU jurisdiction), never plaintext. Files are kept for **at most 48 hours** (1 hour, 1 day, or 2 days). Expiry is enforced on every read, the 15-minute cron deletes expired objects from R2 and D1, and an R2 lifecycle rule (`expire-after-2d`) removes anything the cron might miss, such as a failed upload.
- **Short link (opt-in):** with a password you can tick "Also create a short link" (off by default) to get a link like `p.sgr.ski/k7m2xq`: six characters, no look-alikes. It carries no key, so the password does all the protecting. The server stores the public password salt and the SHA-256 of a **password-derived proof** (split from the AES key with HKDF, so it cannot yield that key). Opening works in two steps: the server first returns only the salt and the derivation method (unknown codes get fake ones keyed with a random server-side secret stored in D1, so existence is not revealed), then releases or burns the message only for a matching proof. Guessing a code therefore gets no ciphertext and cannot consume a one-time message. After **ten wrong passwords** in a row the short link stops working until it expires; the full link is unaffected. The counter is updated atomically before the message is looked up, so parallel guesses do not get past it, and a correct password resets it. The trade-off: anyone who knows a code can lock that short link on purpose. Full links work with or without a password.

### Markdown

Switch on **Markdown** above the message (off by default) for headings, lists, links, tables, and code. A few buttons insert the formatting and **Preview** shows the result. The recipient sees the formatted text and can switch to the source. Format passwords and other exact text as code. Otherwise characters such as `*` and `_` in them can count as formatting and disappear.

The rules are those of [CommonMark](https://commonmark.org/), plus tables, strikethrough, task lists, and bare links as on GitHub. Single line breaks are kept. HTML, link references, and footnotes stay as typed. Images are shown as links, so opening a message never contacts another site. Links must start with `http`, `https`, or `mailto` and open in a new tab. The host or mail address they lead to is shown after them, unless their text already is that address. The renderer is part of this repository (`web/markdown.browser.js`), so no third-party library handles the decrypted text.

The setting is encrypted together with the text, as a ten-byte mark in front of it. The server cannot tell which messages use Markdown.

Whitespace, code, and Unicode text are preserved. Without Markdown, a message is displayed exactly as typed. HTML in a message is never rendered. Losing the complete link means losing access.

## Encryption and privacy

- Encryption and decryption use the browser's Web Crypto API: **AES-256-GCM**, a fresh 12-byte IV, and a 256-bit key.
- Without a password, the browser generates a random key. With a password, **Argon2id** (64 MiB of memory, 3 passes) derives the key from a random 16-byte salt.
- The key, or password salt, stays in the URL fragment after `#`. Browsers do not include that fragment in HTTP requests. Passwords and plaintext are never submitted by the application.
- New links also contain an **independent random 256-bit read token**. Creation sends only its SHA-256 digest. Retrieval sends the token in the POST body over HTTPS; the server checks its digest within the same SQL statement that reads or deletes the message. Knowing the ID or stored digest is insufficient to retrieve or consume a new message. The read token is separate from the encryption key and cannot decrypt the content.
- Cloudflare D1 stores ciphertext (files: R2 does, D1 keeps only the IV), a random ID, creation/expiration timestamps, the password/burn flags, and the read-token digest. The production database uses Cloudflare's EU jurisdiction.
- Public HTTP requests redirect to HTTPS. Responses use `Cache-Control: no-store`, CSP without inline scripts/styles, Trusted Types enforcement in supporting browsers, cross-origin isolation, `Referrer-Policy: no-referrer`, and anti-framing headers. Clipboard reading and unused device APIs are disabled; copying still works.
- After successful retrieval, the app removes the fragment from the current address/history entry, including while waiting for a password. It clears message/link fields on navigation and reloads restored back/forward-cache pages. These measures reduce persistence; they cannot erase earlier copies from browser sync, extensions, memory, or sharing services. The only application preference in local storage is the selected theme.
- The application logs only a generic failure event, with invocation logs and tracing disabled. This does **not** mean the hosting provider has no network metadata or operational logs.

### What “burn after reading” means

The first explicit retrieval atomically deletes the ciphertext from the active database and returns it in one SQL statement. Concurrent requests cannot both retrieve it. Loading the page, link previews using GET/HEAD, and opening the password prompt do not cause an additional retrieval.

Deletion happens **before browser decryption**. A failed network response or lost tab can therefore lose a one-time message. A wrong password can be retried in the same tab because the ciphertext remains in memory. Anyone with the ID and read token can consume a new one-time message even without its encryption key or password; recipients can also save or copy the plaintext. Older v2 links lack a read token and retain their original ID-only retrieval behavior until they expire.

Expiration is checked on every retrieval and never extended or shortened by reading. A scheduled cleanup removes up to 1,000 expired rows every 15 minutes; a backlog can delay physical cleanup without making expired messages readable. Deletion from active storage is not a promise of immediate erasure from provider backups: [D1 Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/) may retain earlier database states.

### Trust boundaries

This is not an audited cryptographic product. You trust the code served by the operator, your browser, and your device. A compromised host could serve altered JavaScript; a compromised browser or extension could read the fragment or plaintext. Link-sharing services and browser history can retain complete links. Passwords are susceptible to offline guessing if an attacker obtains both the ciphertext and password salt; use a strong passphrase.

AES-GCM already provides authenticated encryption. The password KDF is Argon2id, which needs 64 MiB of memory for every guess. Browsers do not offer it natively, so its JavaScript implementation is bundled with the application. Password links created before 2026-12-25 use PBKDF2-HMAC-SHA-256 with 600,000 iterations and still open until they expire. No claim of a cryptographic audit or guaranteed secure deletion is made. See [SECURITY.md](SECURITY.md) for the threat model and reporting guidance.

## Handover notes

- Bindings: D1 `DB`, R2 bucket `FILES` = `secure-pastebin-files` (EU, lifecycle rule `expire-after-2d`), two rate limiters. Migrations `0003`/`0004` add `kind`, `salt`, `short_code`, `auth_hash`; `0005` adds the `server_secrets` table; `0006` adds `failed_attempts` and `kdf`.
- Endpoints: `POST /api/create` (text), `POST /api/upload` (raw ciphertext, options in the `X-Paste-Meta` header), `POST /api/read/:id` (read token), `POST /api/short/:code` (empty body: salt and derivation method, `{proof}`: message). Short URLs `/<6 chars>` serve the same HTML.
- Burn-after-read files: the D1 row is deleted atomically first, then the R2 object is streamed and deleted afterwards.
- The upload limit equals the Workers plan limit (100 MB on Free/Pro). It would need chunking or direct R2 uploads to go higher.

## Local development

Use Node.js 22 or newer and npm. The repository pins development tools in `package-lock.json`; the Worker has no third-party runtime dependencies. The browser ships one: the Argon2id implementation from `@noble/hashes`, bundled from the pinned package into `web/argon2.browser.js` on install and before each build (`npm run vendor`).

```sh
npm ci
npm run db:local
npm run dev
```

Open `http://localhost:8787`. Local D1 state lives under `.wrangler/` and does not affect production.

```sh
npm run types       # regenerate Worker binding/runtime types after config changes
npm run check       # TypeScript, deploy dry run, crypto and local-runtime tests
npm audit           # dependency advisory check
```

Tests exercise real Web Crypto and D1 in Cloudflare's local runtime, including 20 concurrent reads of a one-time message, authorization failures without deletion, v2 compatibility, expiration, request-size limits, malformed input, origin checks, HTTPS enforcement, rate limiting, and password retry.

## Deployment and GitHub updates

Production is the `secure-pastebin` Worker on **p.sgr.ski**. Infrastructure and bindings are defined in [`wrangler.jsonc`](wrangler.jsonc); schema migrations live in [`migrations/`](migrations/).

Cloudflare Workers Builds watches the `main` branch of `koljasagorski/Secure-Pastebin-Cloudflare-Worker`:

| Setting | Value |
| --- | --- |
| Production branch | `main` |
| Root directory | `/` |
| Build command | `npm ci && npm run check` |
| Deploy command | `npm run deploy` |
| Watched paths | All files |
| Preview branches | Disabled |

A push to `main` runs the checks, applies pending D1 migrations, and deploys the Worker. A failing build leaves the currently deployed Worker running. GitHub Actions independently runs CI for pushes and pull requests; Dependabot opens weekly tool/action update PRs. Updates are reviewed before merging.

Inspect deployments in Cloudflare **Workers & Pages → secure-pastebin → Builds**. The Git integration and its build credential are stored by Cloudflare, outside this repository. A GitHub Actions deployment secret is not required. Keep that build credential valid; revoking it stops automatic deployments.

For a manual deployment, authenticate with `npx wrangler login` (or provide a scoped `CLOUDFLARE_API_TOKEN` through your environment), run `npm run check`, then `npm run deploy`. Deploy requires Worker script and route permissions for this account/zone and D1 access for migrations. Never put credentials in source files.

### Deploying your own fork

1. Fork this repository and install dependencies with `npm ci`.
2. Run `npx wrangler login` and `npx wrangler d1 create secure-pastebin`.
3. Replace `account_id`, the D1 `database_id`/name, Worker name, and custom-domain route in `wrangler.jsonc`. Use a domain in an active Cloudflare zone. Alternatively remove `routes` and enable `workers_dev`.
4. Run `npm run types`, `npm run check`, and `npm run deploy`.
5. Connect your fork through Workers Builds using the settings above and a deployment credential with the required permissions.

Cloudflare provisions DNS and HTTPS for a Workers Custom Domain; do not manually add a CNAME to `workers.dev`. See [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/) and [Workers Builds](https://developers.cloudflare.com/workers/ci-cd/builds/).

Creation is limited to 10 requests/minute and retrieval to 60 requests/minute per client IP **per Cloudflare location**. Cloudflare's rate limiter is approximate, not a global quota. Workers, D1, and Builds usage is subject to your Cloudflare plan and limits.

## Changes from version 1

- Fixes the bug that shortened messages to one hour when read.
- Replaces eventually consistent KV get/delete with atomic D1 retrieval and deletion.
- Prevents caller-selected IDs from overwriting messages.
- Bounds request size while streaming, validates encrypted envelopes and expiration, and limits API traffic.
- Uses explicit POST retrieval to avoid accidental consumption by prefetching.
- Updates password derivation, clipboard handling, deployment tooling, and security headers; removes external fonts and inline script handlers.
- Separates server, browser crypto, UI, migrations, and tests; adds CI and dependency updates.

**Version 2 is a storage/API/link-format change.** Existing version 1 KV data and links are not migrated or read by this version. For an existing v1 installation, keep its Worker/domain available until its messages expire before switching. This repository's `p.sgr.ski` deployment starts with a new database.

**Current v3 links add read authorization without changing the AES-GCM envelope.** Migration `0002_read_tokens.sql` adds a nullable digest column. Existing v2 messages remain readable until their original expiration; all new creates require a digest. New links have the form `#v3:id:key-or-salt:read-token[:pwd3]`; `pwd2` marks password links created before 2026-12-25. Tabs opened before this update must refresh before creating another message. The migration is additive and runs before deploying the new Worker.

## Layout

```text
src/worker.ts             HTTP API, security headers, D1 storage, cleanup
web/                     HTML, CSS, browser application, Markdown and crypto
scripts/                 Entry point for the bundled Argon2id implementation
web/fonts/               Self-hosted DM Sans and its OFL license
migrations/              Versioned D1 schema
worker-configuration.d.ts Generated platform/binding types
wrangler.jsonc           Cloudflare deployment configuration
test/                   Crypto, Markdown and local-runtime regression tests
.github/                 CI and Dependabot configuration
```

## License and attribution

[MIT](LICENSE). Original project by [TheGreatAzizi](https://github.com/TheGreatAzizi); maintained deployment and improvements by [koljasagorski](https://github.com/koljasagorski). Original license attribution is preserved.

The bundled DM Sans font is distributed under the [SIL Open Font License](web/fonts/LICENSE), sourced from `@fontsource-variable/dm-sans` 5.3.0.
