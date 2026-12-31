# Troubleshooting

## 1. No WhatsApp QR code, or the state stays on "connecting"

**Outdated web version (most common).** WhatsApp silently refuses old web client versions. Evolution looks up the current one whenever it connects, so a restart fixes it:

```powershell
docker compose restart evolution-api
docker compose logs evolution-api | Select-String "Baileys version"
# expect: Baileys version: 2.3000.<number>
node scripts/pair-whatsapp.js
```

The container needs internet access for this.

**Paired, but every send fails with `bad-request`.** The gateway is too old for WhatsApp. Raise the version in `evolution/Dockerfile` (stay on 2.3.x: 2.4+ needs a licence registration) and run `docker compose up -d --build evolution-api`.

**The gateway stops with "Use the --accept-data-loss flag" after an upgrade.** Its new version wants a table change. Back up the `evolution_api` database first, then run `prisma db push` once by hand with that flag.

**Kernel name (WSL2).** WhatsApp also refuses the WSL2 kernel version as a browser name. `evolution/patch.cjs` replaces it. Check it loaded:

```powershell
docker compose logs evolution-api | Select-String "wsl2-patch"
# expect: [wsl2-patch] applied: os.release()='20.0.04'
```

**Clock drift.** After the laptop sleeps, WSL2's clock can be off, which breaks the handshake. Run `wsl --shutdown`, then restart Docker Desktop.

---

## 2. A webhook returns 401

`phone-upload`, `manual-send` and `geofence-trigger` all need the header `x-webhook-secret` with the value of `GEOFENCE_WEBHOOK_SECRET` from `.env`.

---

## 3. CompreFace returns 401 with "API key not found"

Each CompreFace service has its own key. `CF_RECOGNITION_API_KEY` must come from a service of type **Recognition**, not Detection or Verification.

---

## 4. A photo goes out for the wrong person, or a friend is missed

CompreFace compares every face with the friends it knows, so a stranger still gets a score for whoever they look like most. The app only accepts a match above `FACE_CONFIDENCE_THRESHOLD`, and only if no other friend scores close to it.

See the scores for a photo:

```powershell
node scripts/setup-compreface.js --action=test --photo=photo.jpg
```

- **Wrong person:** add more photos of the friend it was mistaken for, then raise the threshold to `0.99`.
- **Friend missed:** add photos of that friend like the one that was missed (side view, glasses, poor light). Don't go below `0.95`.
- **Two friends who look alike:** add more photos of both.
- **Never recognised at all:** the name in CompreFace and in `friends_contacts` must be exactly the same, in small letters.

---

## 5. A photo is stuck, or was never recognised

```sql
SELECT original_filename, status, process_attempts, faces_detected, last_error FROM media_files WHERE status IN ('pending', 'processing', 'failed');
```

`failed` means three attempts went wrong; `last_error` says why. To try again:

```sql
UPDATE media_files SET status = 'pending', process_attempts = 0 WHERE id = '...';
```

---

## 6. A photo was never delivered

Each send is claimed in `delivery_logs` before it happens, so two runs can't double-send. A row left on `pending` means the connection dropped mid-send: the photo may or may not have arrived, so it is not retried automatically. Check the chat, and if it isn't there:

```sql
UPDATE delivery_logs SET status = 'cancelled' WHERE id = '...';
```

It goes out on the next run.

---

## 7. A database app can't connect

The database isn't open to other programs. Use:

```powershell
docker compose exec app-postgres psql -U autoshare -d autosharepics
```

Or uncomment `ports:` under `app-postgres` in `docker-compose.yml`.

---

## 8. Ingest fails with "Unable to sign without access token"

The Google sign-in expired. In n8n: Credentials -> Google Drive account -> Sign in with Google.

If it expires every 7 days, the Google Cloud OAuth app is still in *Testing*: open Google Cloud Console -> APIs & Services -> OAuth consent screen -> Publish app.

---

## 9. New photos aren't picked up

`01-ingest` checks the inbox folder every 5 minutes. In n8n, look at its Executions: a red run shows the reason. Photos wait in Drive in the meantime, and nothing is imported twice.

---

## 10. The disk fills up

Photos in the cache are kept until you clear them. See [Old data](OPERATIONS.md#old-data).

---

## 11. The iPhone says "The request timed out"

Photos that arrived before the message are safe. Run the shortcut again to send the rest. If it keeps happening:

- Use the PC's name (`http://YOUR_PC_NAME.local:5678/...`), not its IP address.
- The phone must be on the same Wi-Fi, and the PC awake with Docker running.
- Windows Firewall must allow **Docker Desktop Backend** for your network's type (Public or Private). Changing the type can block the phone.
