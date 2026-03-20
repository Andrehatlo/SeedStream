# SeedStream

Browser-based torrent video streamer — paste a magnet link or upload a `.torrent` and stream immediately, no plugins required.

> For content you own or are authorized to access.

---

## Quickstart — GitHub Codespaces (zero install)

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)](https://codespaces.new/Andrehatlo/SeedStream)

1. Click the badge above (or **Code → Codespaces → Create codespace** on this repo).
2. Wait ~60 s for the container to build and `npm install` to finish.
3. The server starts automatically and a **public URL** is forwarded — click it when the browser notification appears, or find it in the **Ports** tab (`3000 → Public`).
4. Paste a magnet link and stream.

The forwarded port is set to **public** in `.devcontainer/devcontainer.json`, so you can share the Codespace URL with others while the Codespace is running.

---

## Local setup

```bash
git clone https://github.com/Andrehatlo/SeedStream.git
cd SeedStream
npm install
npm start
# open http://localhost:3000
```

Node ≥ 18 required.

---

## Docker

```bash
# Build
docker build -t seedstream .

# Run (ephemeral sessions — data lost on restart)
docker run -p 3000:3000 seedstream

# Run with persistent sessions
docker run -p 3000:3000 -v $(pwd)/data:/app/data seedstream
```

---

## Deploy to the cloud

| Platform | How |
|---|---|
| **Railway** | Connect repo → set start command `npm start` → deploy |
| **Render** | New Web Service → repo → `npm start` → deploy |
| **Fly.io** | `fly launch` (detects Node) → `fly deploy` |
| **VPS** | `node server.js` behind nginx / Caddy |

Set the `PORT` environment variable if the platform assigns a dynamic port.

---

## Features

- Magnet URI paste and `.torrent` file upload
- Per-session torrent isolation (cookie-based, no cross-tab leakage)
- Session persistence across server restarts (`sessions.json`)
- Session TTL cleanup — idle sessions auto-expire after 2 h
- Stalled-torrent recovery — reconnects automatically after 3 min stall
- HTTP Range streaming — seek to any position before download completes
- SRT → WebVTT subtitle conversion on the fly
- Auto-selects the largest browser-playable video on load
- Subtitle filename-similarity matching (auto-loads the closest `.srt`/`.vtt`)
- Compatibility labels per format: `high` (mp4/webm), `medium` (mov), `low` (mkv/avi)

---

## API endpoints

| Method | Path | Description |
|---|---|---|
| `POST` | `/api/load-magnet` | Add torrent by magnet URI |
| `POST` | `/api/load-torrent-file` | Add torrent by `.torrent` upload |
| `GET` | `/api/status` | Poll torrent progress, speed, peers |
| `POST` | `/api/unload` | Destroy active torrent |
| `GET` | `/api/auto-select` | Index of largest browser-playable video |
| `GET` | `/api/subtitle-match/:i` | Best subtitle match for video `i` |
| `GET` | `/api/file/:i/meta` | File metadata (mime, compatibility) |
| `GET` | `/stream/:i` | Range-safe video stream |
| `GET` | `/subtitle/:i` | Subtitle (SRT auto-converted to VTT) |

---

## Stack

- **Node.js** ≥ 18
- **Express** 4 — HTTP server and routing
- **WebTorrent** 2 — BitTorrent client with streaming API
- **Multer** — `.torrent` file upload handling
- Vanilla JS frontend — no framework, no bundler
