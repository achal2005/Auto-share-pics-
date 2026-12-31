<div align="center">

# 📸 AutoSharePics

### *Your hangout photos, delivered to your friends on WhatsApp.*

Put photos in an iPhone album. AutoSharePics finds your friends in them and posts them to your group chat, in full quality.

![Self-hosted](https://img.shields.io/badge/Self--Hosted-blueviolet?style=for-the-badge)
![n8n](https://img.shields.io/badge/Powered%20by-n8n-FF6D5A?style=for-the-badge&logo=n8n&logoColor=white)
![Docker](https://img.shields.io/badge/Runs%20on-Docker-2496ED?style=for-the-badge&logo=docker&logoColor=white)

</div>

## 💡 How it works

```mermaid
flowchart LR
    A[📱 iPhone album] -->|Shortcut, on home Wi-Fi| B[04 · Phone Upload]
    B --> C[(☁️ Google Drive)]
    C -->|every 5 minutes| D[01 · Ingest]
    D --> E[02 · Process]
    E <-->|who is in it?| F[🧠 CompreFace]
    G[Every 5 minutes, or a webhook] --> H[03 · Deliver]
    E -.->|recognised photos wait here| H
    H --> I[💬 WhatsApp]
```

| Who is recognised | Where the photo goes |
|:---|:---|
| At least one friend | The group chat |
| At least one friend, but no group is set | A private message to each friend in it |
| Only friends set to `dm_only` | A private message to each of them |
| Nobody, or only people who haven't agreed | Nowhere |

**Don't need face recognition?** Set `FACE_RECOGNITION=false`, and every photo in the album goes to the group, whoever is in it. Consent and `send_preference` aren't checked then, because the app doesn't know who is in a photo.

Photos are sent as documents, so WhatsApp doesn't compress them. Videos are sent as normal videos.

**Sending can be automatic.** With `AUTO_SEND=true`, recognised photos go out by themselves once the whole album has arrived and been checked. It is off at first, so you can test: until then nothing goes to WhatsApp unless you [start a send](docs/SETUP_GUIDE.md#8-send-the-photos).

## ✨ Features

- **Face recognition on your own computer**, with a strict match: if two friends score too close to call, or the match is weak, nothing is guessed.
- **No double sends.** Every send is recorded before it happens, and re-sending the same album changes nothing.
- **Consent built in.** A friend gets nothing until `consent_given` is set, and `erase_friend()` removes their data.
- **Careful with WhatsApp.** Random pauses between messages and a longer break after each batch.
- **iPhone friendly.** HEIC photos, sideways photos and videos all work.

## 🛠️ Built with

| Part | Job |
|:---|:---|
| [n8n](https://n8n.io/) | Runs the four workflows |
| [CompreFace](https://github.com/exadel-inc/CompreFace) | Recognises faces |
| [Evolution API](https://github.com/EvolutionAPI/evolution-api) | Connects to WhatsApp |
| [PostgreSQL](https://www.postgresql.org/) | Remembers photos, friends and sends |
| Google Drive | Inbox for new photos |
| [Caddy](https://caddyserver.com/) | HTTPS, only on a public server |

## 🚀 Quick start

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/), [Node.js](https://nodejs.org/) 18 or newer, a Google account and WhatsApp on your phone.

```bash
git clone https://github.com/achal2005/Auto-share-pics-.git
cd Auto-share-pics-
copy .env.example .env            # macOS/Linux: cp .env.example .env
# fill in .env, then:
node scripts/validate-env.js
docker compose up -d --build
```

Then follow the [setup guide](docs/SETUP_GUIDE.md) to connect WhatsApp and Google Drive, import the workflows, add friends and set up the iPhone.

| Service | Address |
|:---|:---|
| n8n | [localhost:5678](http://localhost:5678) |
| CompreFace | [localhost:8000](http://localhost:8000) |
| Evolution API | [localhost:8080](http://localhost:8080) |

## 👥 Add a friend

A friend needs a face **and** a phone number, saved under exactly the same name in small letters.

1. **Face:** in [CompreFace](http://localhost:8000), open your app, then the Recognition service, then **Manage Collection**. Add a subject such as `alice` with 5 or more clear photos of them alone.
2. **Number:** ask them first, then save the contact. See [Add your friends](docs/SETUP_GUIDE.md#6-add-your-friends).

## ⚙️ Settings

These are in `.env`. Run `docker compose up -d` after a change.

| Setting | Default | Meaning |
|:---|:---:|:---|
| `WHATSAPP_GROUP_JID` | empty | The group that gets the photos |
| `AUTO_SEND` | `false` | `true` sends by itself, without anyone checking the photos first |
| `FACE_RECOGNITION` | `true` | `false` sends every photo to the group, without checking faces |
| `FACE_CONFIDENCE_THRESHOLD` | `0.98` | How sure a match must be. Higher means fewer mistakes and more skipped photos |
| `FACE_DETECT_LIMIT` | `10` | Frames checked in each video |
| `WA_MIN_DELAY_MS` / `WA_MAX_DELAY_MS` | `4000` / `12000` | Random pause between messages |
| `WA_BATCH_SIZE` / `WA_BATCH_COOLDOWN_MS` | `8` / `180000` | Take a longer break after this many messages |

> ⚠️ Don't make the WhatsApp pauses shorter. Sending too fast can get your number banned.

## 🔒 Privacy

- Face data and the photo cache stay on your computer.
- The photos themselves also go through **your Google Drive** and **WhatsApp**.
- Everyone in the group sees every photo sent there, so only put photos in the album that all of them may see.
- Passwords and keys live in `.env`, which is never committed. Neither are friends' photos.

## 📁 Project structure

```
├── docker-compose.yml          all services
├── docker-compose.prod.yml     extra settings for a public server
├── .env.example                settings template
├── workflows/                  the four n8n workflows
│   ├── 01-ingest.json            Google Drive → computer
│   ├── 02-process.json           face recognition
│   ├── 03-deliver.json           WhatsApp
│   └── 04-phone-upload.json      iPhone → Google Drive
├── db/
│   ├── init/                   database schema, loaded on first start
│   └── sample_queries.sql      useful look-ups
├── scripts/
│   ├── validate-env.js         check .env
│   ├── pair-whatsapp.js        connect WhatsApp
│   ├── setup-compreface.js     add, list, test and delete faces
│   └── env.js                  shared: reads .env
├── n8n/                        n8n image with the photo tools added
├── evolution/                  WhatsApp gateway image with a Windows fix
├── caddy/                      HTTPS for a public server
├── tests/                      end-to-end test with a fake Drive and WhatsApp
└── docs/
```

## 📖 Documentation

| | |
|:---|:---|
| [Setup guide](docs/SETUP_GUIDE.md) | Install, connect accounts, add friends, set up the iPhone |
| [Operations](docs/OPERATIONS.md) | Backups, consent, updates, testing, public server |
| [Troubleshooting](docs/TROUBLESHOOTING.md) | Common problems and fixes |
| [Architecture](docs/ARCHITECTURE.md) | How each part works inside |
