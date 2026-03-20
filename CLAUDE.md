# CLAUDE.md — SeedStream

This file provides context for AI assistants working in this codebase.

---

## Project overview

**SeedStream** is a self-hosted, browser-based torrent video streamer built on
Node.js, Express, and WebTorrent.  It lets a user paste a magnet link or upload
a `.torrent` file and immediately stream the contained video files inside any
modern browser — no plugins, no Electron, no client install.

The app targets content the operator owns or is authorized to access.  There is
intentionally **no piracy-index integration** (no search, no tracker scraping).

---

## How to run

```bash
npm install          # first time only
npm start            # http://localhost:3000

PORT=8080 npm start  # custom port
```

Node ≥ 18 is required (uses top-level async/await and `fs.existsSync`).

---

## Directory structure

```
SeedStream/
├── server.js          # Express server + WebTorrent logic (single file, ~450 lines)
├── package.json       # Dependencies: express, multer, webtorrent
├── sessions.json      # Auto-generated at runtime; persists magnet sessions
├── public/
│   ├── index.html     # Shell HTML — panels: Load, Status, Files, Player
│   ├── app.js         # Vanilla JS frontend (~350 lines, no framework)
│   └── style.css      # Dark-mode CSS (~300 lines, CSS custom properties)
└── CLAUDE.md          # This file
```

---

## Architecture

```
Browser (app.js)
  │  cookie: tbsid=<hex>
  ▼
Express (server.js)
  ├── /api/load-magnet       POST — add torrent to WebTorrent, return summary
  ├── /api/load-torrent-file POST — multer upload, add torrent, return summary
  ├── /api/status            GET  — poll: torrent progress, speed, peers
  ├── /api/unload            POST — destroy torrent for this session
  ├── /api/file/:index/meta  GET  — file metadata (mime, compatibility)
  ├── /api/auto-select       GET  — returns index of largest browser-playable video
  ├── /api/subtitle-match/:i GET  — best subtitle match by filename similarity
  ├── /stream/:index         GET  — HTTP Range streaming (seek-safe)
  └── /subtitle/:index       GET  — subtitle bytes (SRT → WebVTT conversion)
WebTorrent client (one shared instance)
  └── one Torrent per session (isolated by session ID)
```

---

## Key design decisions

### Session isolation
Each browser tab gets a random 48-char hex cookie (`tbsid`).  Each session owns
at most one active torrent at a time.  Sessions are stored in an in-process
`Map`; on server restart they are restored from `sessions.json`.

### Persistence (`sessions.json`)
Magnet URIs are written to `sessions.json` on every load/unload and on
`SIGINT`.  On startup, `restorePersistence()` re-adds every saved magnet whose
`lastActivity` is within the TTL window (default 2 h).  `.torrent` file
uploads are ephemeral (no file path to persist), but their generated magnet URI
is saved after metadata resolves.

### Session TTL
A `setInterval` runs every 10 min and removes sessions idle for >`SESSION_TTL_MS`
(default 2 h).  Idle means no HTTP request has called `touchSession()`.

### Stall recovery
A second `setInterval` runs every 30 s.  If a torrent shows 0 download speed
**and** 0 peers for >`STALL_TIMEOUT_MS` (default 3 min), the torrent is
destroyed and re-added from its saved magnet URI.  Only applies to
magnet-backed sessions.

### HTTP Range streaming
`/stream/:index` handles the `Range` header manually so browsers can scrub to
any position before the file is fully downloaded.  `Cache-Control: no-store`
prevents stale partial content.

### Subtitle conversion
`/subtitle/:index` streams `.vtt` verbatim and converts `.srt` to WebVTT
on-the-fly via a regex timestamp replacement (`HH:MM:SS,mmm` → `HH:MM:SS.mmm`).
Both are served as `text/vtt` so the `<track>` element works in all browsers.

### Auto-select
`GET /api/auto-select` ranks video files: browser-playable first, then by
descending file size.  The frontend calls this automatically after every torrent
load and plays the winner, then calls `GET /api/subtitle-match/:videoIndex` to
find the closest subtitle by filename similarity.

### Compatibility levels
Each file is tagged with `compatibility: "high" | "medium" | "low" | "unknown"`:
- **high** — `.mp4`, `.m4v`, `.webm` (broadest browser support)
- **medium** — `.mov` (Safari-ok, patchy elsewhere)
- **low** — `.mkv`, `.avi` (rarely play natively)

---

## Frontend conventions (`public/app.js`)

- **No framework** — vanilla DOM, `fetch`, event listeners.
- All HTML interpolation goes through `escapeHtml()` to prevent XSS.
- `jsonFetch()` is the single fetch wrapper; it throws on non-2xx.
- `startPolling()` / `stopPolling()` manage a 1500 ms `setInterval` that calls
  `/api/status` to update stats and the file list without a full re-render.
- File list is re-rendered only when files change or `selectedVideoIndex` changes
  (detected via JSON stringification of `[index, name, length]` tuples).

## Styling conventions (`public/style.css`)

- CSS custom properties on `:root` for all colours; never hard-code hex in rules.
- BEM-ish class names: `file-item`, `file-item.selected`, `file-meta`.
- Badge variants via modifier classes: `.badge`, `.badge-ok`, `.badge-warn`, `.badge-danger`.
- Responsive at 640 px: `flex-direction: column` for rows and file items.

## Server conventions (`server.js`)

- One `WebTorrent` client is shared across all sessions; each session gets one
  `client.add()` call and its own download directory in `os.tmpdir()`.
- All route handlers call `getOrCreateSessionId` then `touchSession` so the TTL
  resets on every request.
- Mutations to session state (`torrent`, `magnetURI`, etc.) happen through the
  `state` reference returned by `getSessionState()` — never replace the Map entry.
- `destroyTorrentForSession()` null-checks and returns a resolved Promise when
  there is nothing to destroy (safe to `await` unconditionally).

---

## Deployment notes

SeedStream **requires a Node.js server process** — it cannot be hosted on
GitHub Pages or any purely-static host.  Options:

| Platform | Notes |
|---|---|
| Local machine | `npm start` |
| VPS / bare metal | `node server.js` behind nginx/Caddy |
| Railway / Render | Set `PORT` env var; `npm start` as start command |
| Docker | `docker build -t seedstream . && docker run -p 3000:3000 seedstream` |
| Fly.io | `fly launch` with Node runtime |

A `Dockerfile` is a natural next addition (see upgrade roadmap below).

---

## Upgrade roadmap (next tasks for AI assistants)

1. **Docker support** — `Dockerfile` + `.dockerignore`
2. **Admin UI** — `/admin` page listing all active sessions with peer counts
3. **Poster/preview extraction** — generate thumbnail from first keyframe via ffmpeg
4. **Download progress notifications** — server-sent events instead of polling
5. **Multi-torrent per session** — extend session state to a list of torrents
6. **Authentication** — simple shared-secret header or htpasswd for multi-user
7. **Test suite** — Jest unit tests for `nameSimilarity`, `srtToVtt`, range logic

---

## Dependencies

| Package | Version | Purpose |
|---|---|---|
| `express` | ^4.21 | HTTP server and routing |
| `multer` | ^1.4.5-lts.1 | Multipart form handling (`.torrent` upload) |
| `webtorrent` | ^2.5 | BitTorrent client with streaming API |

No build step.  No TypeScript.  No bundler.  Edit and refresh.
