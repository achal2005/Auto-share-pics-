# Operations

Run commands from the project folder. The examples use the names from `.env.example`.

## Look things up

```bash
docker compose exec app-postgres psql -U autoshare -d autosharepics
```

[db/sample_queries.sql](../db/sample_queries.sql) has queries for sessions, waiting photos, failed sends and friends.

## Consent and deleting a friend

Face data is sensitive. Ask before adding someone, and set `consent_given = true` only once they agree. Until then they count as not recognised: a photo of only them isn't sent, and they aren't named in captions. A photo that also shows a friend who agreed is still sent.

To delete someone, do both:

```sql
SELECT * FROM erase_friend('alice');
```

```bash
node scripts/setup-compreface.js --action=delete --friend=alice
```

Photos they are in stay in Google Drive, in the cache and in WhatsApp chats.

## Staying safe on WhatsApp

This uses an unofficial connection, and WhatsApp can ban numbers that behave like a bot.

- Keep the pauses in `.env` as they are.
- Small batches are safer: about 30 photos at a time, twice a day. With the default pauses, 100 photos take about 50 minutes and 200 about 1 hour 45 minutes.
- Avoid sending in the middle of the night.

## Backups

Back up `.env` too, above all `N8N_ENCRYPTION_KEY`: without it the credentials saved in n8n can't be read. Backups contain private data, so don't commit or share them.

```bash
mkdir backups
docker compose exec app-postgres pg_dump -U autoshare -Fc -f /tmp/app.dump autosharepics
docker compose cp app-postgres:/tmp/app.dump backups/app.dump
docker compose exec app-postgres pg_dump -U autoshare -Fc -f /tmp/whatsapp.dump evolution_api
docker compose cp app-postgres:/tmp/whatsapp.dump backups/whatsapp.dump
docker compose exec compreface-postgres pg_dump -U compreface -Fc -f /tmp/faces.dump frs
docker compose cp compreface-postgres:/tmp/faces.dump backups/faces.dump
```

If `EVOLUTION_DB_NAME` in `.env` isn't `evolution_api`, use that name. The original photos are in Google Drive.

## Old data

`sweep_retention()` clears face data and file paths older than a year. Nothing runs it for you:

```sql
SELECT * FROM sweep_retention();
```

```bash
docker compose exec n8n sh -c "find /home/node/media_cache -type f -mtime +365 -delete"
```

## Updating

1. Back up first.
2. Get the new version and run `docker compose up -d --build`.
3. Bring the database up to date. This is safe to repeat:

   ```bash
   docker compose cp db/init/001_schema.sql app-postgres:/tmp/schema.sql
   docker compose exec app-postgres psql -v ON_ERROR_STOP=1 -U autoshare -d autosharepics -f /tmp/schema.sql
   ```

4. Import the changed workflows again, choose the credentials, and activate them. If **02 Process** gets a new ID, update `WORKFLOW_PROCESS_ID`.

Coming from a version without `phone_uploads`? That one didn't mark sent photos as delivered, so they could go out again. Run this once before the next send:

```sql
UPDATE media_files m SET status = 'delivered' WHERE status = 'processed' AND EXISTS (
  SELECT 1 FROM delivery_logs d WHERE d.media_file_id = m.id AND d.status IN ('sent', 'delivered', 'read'));
```

## Testing

The end-to-end test runs the real workflows and face recognition against a throwaway database, a fake Google Drive and a fake WhatsApp. Nothing is really sent, and your friends' data isn't touched.

It needs the app running, Python, `ffmpeg`, and 4 photos each of two different people in `reference_photos/alice/` and `reference_photos/bob/`, named `alice_1.png` and so on.

```bash
pip install pillow pillow-heif numpy
python tests/make-samples.py
node tests/e2e.js
```

## On a public server

At home, skip this. To reach n8n from outside your home, a private network such as [Tailscale](https://tailscale.com/) is simpler and safer than opening it to the internet.

`docker-compose.prod.yml` adds Caddy with automatic HTTPS and closes every other port. Point two domain names at the server, fill in the last block of `.env`, then:

```bash
docker compose -f docker-compose.yml -f docker-compose.prod.yml up -d --build
```

Allow at least 8 GB of memory: the services use about 4 GB when idle, and more while recognising faces.
