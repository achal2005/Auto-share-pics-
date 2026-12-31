# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Project: AutoSharePics

Self-hosted pipeline that automatically distributes hangout photos to friends via WhatsApp using AI face recognition.

**Flow:** iPhone album → n8n (Phone Upload) → Google Drive → n8n (Ingest → Process → Deliver) → WhatsApp
**Side systems:** PostgreSQL (state), CompreFace (face AI), Evolution API (WhatsApp gateway)

## Repository layout

- [docker-compose.yml](docker-compose.yml) — full service stack
- [db/init/001_schema.sql](db/init/001_schema.sql) — the whole schema. Runs on first PostgreSQL boot, safe to re-run
- [db/sample_queries.sql](db/sample_queries.sql) — operator queries
- [workflows/](workflows/) — n8n workflow JSON (`01-ingest`, `02-process`, `03-deliver`, `04-phone-upload`)
- [scripts/](scripts/) — `validate-env.js`, `pair-whatsapp.js`, `setup-compreface.js`; `env.js` is their shared `.env` reader
- [n8n/](n8n/), [evolution/](evolution/) — Dockerfiles for the two customised images
- [tests/e2e.js](tests/e2e.js) — end-to-end test
- [docs/SETUP_GUIDE.md](docs/SETUP_GUIDE.md) — step-by-step install
- [docs/OPERATIONS.md](docs/OPERATIONS.md) — consent, backups, updates, testing, public server

## Common commands

```bash
# Start everything
docker compose up -d --build

# Tail a service
docker compose logs -f n8n
docker compose logs -f evolution-api

# Reset (destructive — wipes volumes)
docker compose down -v

# Upload one friend's faces to CompreFace (first: cd scripts && npm install)
node scripts/setup-compreface.js --action=upload --friend=alice --photos=reference_photos/alice

# Test recognition on one photo
node scripts/setup-compreface.js --action=test --photo=./test.jpg --threshold=0.98

# Pair WhatsApp (shows the QR code)
node scripts/pair-whatsapp.js

# End-to-end test: fake Drive + WhatsApp, throwaway DB, nothing is really sent
python tests/make-samples.py && node tests/e2e.js
```

Service URLs (local): n8n `:5678`, CompreFace `:8000`, Evolution API `:8080`, PostgreSQL not published (use `docker compose exec app-postgres psql`).

## Database

Single PostgreSQL instance shared by n8n, the app, and Evolution API (CompreFace has its own).

Tables:
- `friends_contacts` — CompreFace `subject_name` ↔ WhatsApp JID. JID is auto-derived via trigger.
- `hangout_sessions` — 6-hour time-windowed groupings. Nothing sets its `is_delivered`; read it from `v_session_summary`.
- `media_files` — every photo/video. Status: `pending → processing → processed → delivered | failed | skipped`. `gdrive_file_id` and `idempotency_key` enforce dedup.
- `delivery_logs` — one row per send. Unique index on `(media_file_id, recipient_jid)` prevents duplicate sends.
- `phone_uploads` — photos already received from the phone, so a re-sent album isn't uploaded twice.

Helper views: `v_ready_to_deliver`, `v_session_summary`.

## Working in this repo

- **n8n workflows are the source of truth for business logic.** Don't reimplement routing in scripts; edit the JSON in `workflows/` (export from n8n UI after editing, then commit).
- **Routing rule:** photos with any friend → group chat as document; a DM each if `WHATSAPP_GROUP_JID` is empty or everyone in the photo is `dm_only`; videos → sent as media. `FACE_RECOGNITION=false` skips the face checks: everything → group, never a DM.
- **Session windowing:** new session starts when there's a 6+ hour gap between photo `taken_at` timestamps. Sessions are deterministic — recompute, don't mutate.
- **Idempotency is non-negotiable.** Always honor `gdrive_file_id` UNIQUE and the `delivery_logs` dedup index. WhatsApp double-sends are user-visible failures.
- **Process and deliver loop one item at a time.** Don't batch them: batching is what once put one photo's faces on another.
- **n8n Postgres nodes:** pass values through `queryReplacement` as an array, never inside the SQL. Set `alwaysOutputData` on writes, or a write that matches no rows silently ends the run.
- **`AUTO_SEND`** decides whether `03-deliver` starts by itself. Its schedule must never run next to another delivery: that would halve the pauses.
- **Rate limiting matters.** WhatsApp bans are real. Respect `WA_MIN_DELAY_MS`/`WA_MAX_DELAY_MS`/`WA_BATCH_SIZE`/`WA_BATCH_COOLDOWN_MS`. Don't add a "fast path" that skips delays.
- **Secrets stay in `.env`.** Never commit `.env`, `reference_photos/`, or extracted `media_cache` content.
- **Schema changes go in `db/init/001_schema.sql`**, written so the file can be re-run (`IF NOT EXISTS`, `OR REPLACE`; a new column needs `ALTER TABLE … ADD COLUMN IF NOT EXISTS`). Existing DBs only get them when the file is re-run by hand: see docs/OPERATIONS.md.

## Known issues

- **WhatsApp QR loop (fixed).** Two causes: WhatsApp refuses outdated web versions (Evolution 2.3+ looks up the current one itself) and the WSL2 kernel name (`evolution/patch.cjs`). See docs/TROUBLESHOOTING.md.
- **Google sign-in expires after 7 days** while the Google Cloud OAuth app is in *Testing*. Publish it to stop that.

## Conventions

- PowerShell is the default shell; Bash is available via the Bash tool. Use forward slashes for paths inside Docker; backslashes only for host paths in PS examples.
- `subject_name` in CompreFace **must exactly match** `friends_contacts.subject_name` (case-sensitive). Lower-case everything by convention.
- Phone numbers: country-code-prefixed digits only, no `+` (e.g. `919876543210`). The DB trigger appends `@s.whatsapp.net`.
- Confidence threshold `0.98` is the tuned default (real friends 0.99+, strangers up to 0.90). Don't change without re-running `--action=test` on a labeled set.
