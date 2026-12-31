# Setup guide

You need Docker Desktop, Node.js 18 or newer, a Google account and WhatsApp on your phone. Run commands from the project folder. In PowerShell, write `curl.exe` instead of `curl`.

## 1. Settings

```bash
copy .env.example .env
notepad .env
```

Fill in the passwords and your own WhatsApp number. The comments in the file say how to make each one. Four values come later: `CF_RECOGNITION_API_KEY`, `GDRIVE_FOLDER_ID`, `WORKFLOW_PROCESS_ID` and `WHATSAPP_GROUP_JID`.

```bash
node scripts/validate-env.js
```

## 2. Start

```bash
docker compose up -d --build
```

The first start downloads several GB, so it can take a while. Then check these open:

| Service | Address | First visit |
|---|---|---|
| n8n | http://localhost:5678 | Create the owner account |
| CompreFace | http://localhost:8000 | Create an account (it stays on this computer) |
| Evolution API | http://localhost:8080 | Nothing to do |

## 3. WhatsApp

```bash
cd scripts
npm install
cd ..
node scripts/pair-whatsapp.js
```

Scan the code with your phone: **WhatsApp → Linked devices → Link a device**.

**Group:** to send photos to a group, list your groups, copy the `id` of the right one (it ends with `@g.us`) into `WHATSAPP_GROUP_JID` in `.env`:

```bash
curl "http://localhost:8080/group/fetchAllGroups/autoshare?getParticipants=false" -H "apikey: YOUR_EVOLUTION_API_KEY"
```

Leave it empty to message each friend privately instead.

## 4. CompreFace

1. Create an application called **AutoSharePics**.
2. Add a service of type **Recognition**. Other types won't work.
3. Copy its API key into `CF_RECOGNITION_API_KEY` in `.env`.

## 5. Workflows and Google Drive

1. In Google Drive, make a folder for new photos. Copy the last part of its address into `GDRIVE_FOLDER_ID` in `.env`.
2. In n8n, import the four files from `workflows/` (**Workflows → Import from File**).
3. Add two credentials, and choose them in every Google Drive and Postgres node:
   - **Google Drive OAuth2**. In Google Cloud Console, publish the OAuth app, or the sign-in ends after 7 days.
   - **Postgres**: host `app-postgres`, port `5432`, database, user and password from `.env`.
4. Open **02 Process** and copy the ID from its address into `WORKFLOW_PROCESS_ID` in `.env`.
5. Run `docker compose up -d` so the new settings are used.
6. Activate all four workflows.

## 6. Add your friends

Ask each friend first: this uses face recognition, and their photos go to WhatsApp.

A friend needs a face **and** a number, saved under **exactly the same name in small letters**.

**Face.** In CompreFace, open the application, then the Recognition service, then **Manage Collection**, and add a subject with their photos. Or put the photos in a folder and run:

```bash
node scripts/setup-compreface.js --action=upload --friend=alice --photos=reference_photos/alice
```

Use 5 or more photos of only that person: front, slightly left and right, in good light, without sunglasses. Friends who look alike need more.

**Number.** Country code first, digits only, no `+`:

```bash
docker compose exec app-postgres psql -U autoshare -d autosharepics
```

```sql
INSERT INTO friends_contacts (subject_name, display_name, phone_number, consent_given, consent_date)
VALUES ('alice', 'Alice', '919876543210', true, NOW());
```

`send_preference` is optional:

| Value | Meaning |
|---|---|
| `both` | The group, or a private message if no group is set (default) |
| `dm_only` | Private messages. A photo with other friends in it still goes to the group |
| `group_only` | Never a private message |
| `none` | Treated as not recognised |

**Check it** with a photo you haven't added:

```bash
node scripts/setup-compreface.js --action=test --photo=photo.jpg
```

## 7. Photos from the iPhone

The phone sends one album to n8n, which puts the photos in Google Drive.

1. In Photos, create an album called **AutoShare**.
2. In Shortcuts, make a new shortcut:
   - **Find Photos** where *Album* is *AutoShare*
   - **Repeat with Each**, and inside it **Get Contents of URL**:
     - URL: `http://YOUR_PC_NAME.local:5678/webhook/phone-upload` (`hostname` prints the name). Don't use the IP address: it changes when the PC moves between cable and Wi-Fi.
     - Method: **POST**
     - Header: `x-webhook-secret` with the value of `GEOFENCE_WEBHOOK_SECRET` from `.env`
     - Request Body: **Form**, one field of type **File**, key `photo`, value *Repeat Item*
3. In **Settings → Apps → Shortcuts → Advanced**, turn on **Allow Sharing Large Amounts of Data**, or iOS stops an album of about 20 photos or more.
4. Run it once and allow access to photos and the local network.
5. Add an automation: **Wi-Fi**, your home network, with **Confirm Before Run** off. Don't pick *Any Network*: that would send the secret over other people's Wi-Fi. On iOS 27 the automation is inside the shortcut: tap the search box, then **Automation**. Under ⓘ → **Privacy**, turn on **Allow Running When Locked**.

The whole album is sent every time, and photos that already arrived are skipped. If a run stops halfway, just run it again: it carries on where it stopped. Take photos out of the album once they have been shared, so runs stay short. The answer is `saved`, `already have it`, or an `error` that says what to fix.

⚠️ Everything in the album is shared: a photo with a friend in it goes out with the next send. With `FACE_RECOGNITION=false`, every photo does.

## 8. Send the photos

**By itself:** set `AUTO_SEND=true` in `.env` and run `docker compose up -d`. Every 5 minutes the app checks for new photos, and sends once the album has stopped arriving and every face is checked. Nobody checks the photos first, so test it by hand before you turn this on.

**By hand:** with `AUTO_SEND=false`, recognised photos wait until you start a send. Both addresses need the `x-webhook-secret` header:

| Address | When it sends |
|---|---|
| `/webhook/manual-send` | Right away |
| `/webhook/geofence-trigger` | After 5 minutes, so uploads can finish. Made for an **Arrive** automation on the phone |

```bash
curl -X POST http://localhost:5678/webhook/manual-send -H "x-webhook-secret: YOUR_SECRET"
```

You get a WhatsApp summary after each send.
