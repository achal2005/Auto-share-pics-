# AutoSharePics — Architecture

## Goal

Take photos shot during a hangout, find which friends are in them with face recognition, and send the originals over WhatsApp without sorting by hand.

## Data flow

```mermaid
flowchart LR
    iPhone[iPhone album] -->|iOS Shortcut| Phone[04-phone-upload]
    Phone --> GDrive[(Google Drive folder)]
    GDrive -->|n8n poll| Ingest[01-ingest]
    Ingest -->|insert pending| AppDB[(PostgreSQL: media_files)]
    Ingest -->|file| Cache[(media_cache volume)]
    Ingest -->|trigger| Process[02-process]

    Process -->|/recognize| CF[(CompreFace)]
    CF -->|matches| Process
    Process -->|attach_to_session| AppDB
    Process -->|status=processed| AppDB

    Geofence[iOS Shortcut /geofence webhook] -->|shared secret| Deliver[03-deliver]
    Manual[manual-send webhook] -->|shared secret| Deliver
    Deliver -->|load + claim| AppDB
    Deliver -->|throttled sendMedia| Evo[Evolution API]
    Evo -->|Baileys WS| WA[(WhatsApp)]
    Deliver -->|delivery_logs| AppDB
```

## Stages

### 04-phone-upload

**Trigger:** `POST /webhook/phone-upload` from an iOS Shortcut, one photo or video per request, with the `x-webhook-secret` header.

**Idempotency:** the shortcut re-sends the whole album, and a second copy in Drive would get a new ID and reach friends twice. So each file is claimed in `phone_uploads` first, by name and capture time (or size when there is no EXIF). The phone is answered as soon as its photo is claimed, and Drive follows (3 tries), so a long album isn't held up. The claim is released if Drive still refuses, and the next album run sends the photo again.

### 01-ingest

**Trigger:** every 5 minutes, lists photos and videos in `GDRIVE_FOLDER_ID`.

**Idempotency:** files already in `media_files` are skipped before download; the UNIQUE on `gdrive_file_id` absorbs overlapping runs. Files are cached as `<drive id>.<ext>`, because original names can hold quotes, slashes or shell characters.

**Output:** A `media_files` row with `status='pending'`, the file written to `media_cache`, and an explicit Execute-Workflow call into `02-process`.

### 02-process

**Trigger:** Sub-workflow call from `01-ingest`, *or* a 30-minute sweep for retries.

**Steps:**

1. Claim up to 200 files in one atomic `UPDATE ... FOR UPDATE SKIP LOCKED`. This also re-claims files stuck in `processing` for 30+ minutes, and gives up after 3 attempts.
2. Loop **one file at a time**, so faces can never be attributed to a different photo.
3. Extract frames with ffmpeg into upright JPEGs of at most 1920 px: one for a photo, up to `FACE_DETECT_LIMIT` keyframes for a video. HEIC goes through `heic-convert` first. CompreFace ignores EXIF rotation, can't read HEIC and rejects files over 5 MB.
4. POST each frame to CompreFace `/recognize` with `det_prob_threshold=0.8`, `prediction_count=20`. "No face found" is an HTTP 400 with code 28 and counts as zero faces.
5. **Filtering:** drop a match if (a) `top.similarity < FACE_CONFIDENCE_THRESHOLD` *or* (b) the best *different* subject has odds (`s / (1 - s)`) within 2.5× of it (ambiguous).
6. `attach_to_session(...)` under an advisory lock, then `status='processed'`.

With `FACE_RECOGNITION=false`, step 1 marks every file `processed` and the rest is skipped.

### 03-deliver

**Trigger:** `POST /webhook/geofence-trigger` (waits 5 minutes for uploads) or `POST /webhook/manual-send`, both with the `x-webhook-secret` header. With `AUTO_SEND=true` also every 5 minutes, if no photo is still arriving or being checked and no other run is active.

**Steps:**

1. Stop if WhatsApp isn't connected.
2. Mark photos as `skipped` if nobody was recognised, or the only friend can't be sent to.
3. **Routing**, in one query. Only active friends with consent count:
   - Any friend → group chat.
   - `WHATSAPP_GROUP_JID` empty, or everyone in the photo is `dm_only` → a DM each (unless `send_preference` is `group_only` or `none`).
   - `FACE_RECOGNITION=false` → everything to the group, nothing `skipped`, never a DM.
4. For each send: wait `random(WA_MIN_DELAY_MS, WA_MAX_DELAY_MS)`, or `WA_BATCH_COOLDOWN_MS` after every `WA_BATCH_SIZE` sends; claim it in `delivery_logs`; upload the original file (photos as documents, videos as media); record the result.
5. A photo becomes `delivered` once every recipient has it. A summary goes to `MY_WHATSAPP_NUMBER`.

## Key data invariants

| Invariant | Enforced by |
|---|---|
| Same Google Drive file processed at most once | UNIQUE on `media_files.gdrive_file_id` |
| Same media never sent to same recipient twice | Claimed before sending via unique `idempotency_key`; partial unique on `delivery_logs (media_file_id, recipient_jid) WHERE status IN ('sent','delivered','read')` |
| Two concurrent ingests can't double-create a session | `attach_to_session()` advisory lock |
| `subject_name` matches between CompreFace and DB | CHECK `subject_name = lower(subject_name)`; `setup-compreface.js` lowercases too. In the CompreFace page it is up to you |
| An erased friend is gone from past media | `erase_friend()` strips the `friends_identified` arrays |

## Tunable knobs (defaults are the safe regime)

| Knob | Default | Effect of raising | Effect of lowering |
|---|---|---|---|
| `FACE_CONFIDENCE_THRESHOLD` | 0.98 | Fewer false positives, more "Unknown" | More matches, more wrong-person sends |
| `CF_IMG_LIMIT` | 1024 | Better recall on small faces, slower CompreFace | Faster, misses 5+ person group photos |
| `WA_MIN/MAX_DELAY_MS` | 4000/12000 | Safer (less ban risk), slower | Faster, real ban risk |
| `WA_BATCH_SIZE` | 8 | Bigger bursts before cooldown | More frequent cooldowns |
| Session window | 6h | Fewer, larger sessions | More, smaller sessions |

## Failure modes & recovery

| Failure | Detection | Recovery |
|---|---|---|
| Drive transient 5xx | download error | File is skipped and picked up by the next run, 5 minutes later |
| Unreadable photo or video | ffmpeg error | Retried, then `status='failed'` with `last_error`; `UPDATE media_files SET status='pending', process_attempts=0` to retry |
| CompreFace down or slow | HTTP error | Retried on the next run, `failed` after 3 attempts |
| n8n crash mid-photo | `processing` for 30+ minutes | Claimed again by the next run |
| Send refused | Evolution returns an error | `failed`, retried on the next trigger, up to 5 times |
| Connection lost mid-send | timeout or reset | Stays `pending`: it may have arrived, so it is never re-sent automatically |
| WhatsApp logged out | Connection check before each run | Run stops before sending; pair again with `scripts/pair-whatsapp.js` |
| Operator wants to "rewind" delivery | manual SQL | `UPDATE delivery_logs SET status='cancelled' ...` and `UPDATE media_files SET status='processed' ...`, then trigger `03-deliver` |
| GDPR right-to-erasure | `SELECT * FROM erase_friend('alice')` | Strips face data from media and anonymises the contact. Delete the CompreFace subject too |

## Security boundaries

- All backend services live on `compreface_net` (internal only) and `autoshare_net` (bridge). CompreFace and Evolution bind to `127.0.0.1`. n8n is reachable on the LAN so the phone can reach it. In prod only Caddy publishes ports.
- Secrets enter via `.env` and are validated by `scripts/validate-env.js` before `docker compose up`.
- All three webhooks require the `x-webhook-secret` header and answer 401 without it. If the secret is unset, everything is refused.
- CompreFace embeddings are biometric data. They are in the `compreface_postgres_data` volume: encrypt the host disk. Consent is recorded in `friends_contacts`.

## Things explicitly NOT in scope

- Several users. One owner, one group of friends.
- Real-time delivery. Photos wait until the album is complete, or until a send is started.
- Cloud failover. Single-host. Restart container or restore volume.
- Per-message opt-out. A friend can only opt out as a whole, with `send_preference` or `is_active`.
