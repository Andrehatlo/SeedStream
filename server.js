/**
 * SeedStream — browser-based torrent video streamer
 *
 * Startup:
 *   npm install
 *   npm start          # http://localhost:3000
 *   PORT=8080 npm start
 *
 * Features:
 *   - Magnet URI paste and .torrent file upload
 *   - Per-session torrent isolation (cookie-based)
 *   - Session persistence across server restarts (sessions.json)
 *   - Session TTL cleanup (idle sessions auto-expire)
 *   - Stalled-torrent recovery (auto reconnect after 3 min stall)
 *   - HTTP Range streaming for seek-safe video playback
 *   - SRT → WebVTT subtitle conversion
 *   - Auto-select largest browser-playable video endpoint
 *   - Subtitle filename-similarity matching endpoint
 */

import express    from "express";
import path       from "path";
import fs         from "fs";
import os         from "os";
import crypto     from "crypto";
import multer     from "multer";
import WebTorrent from "webtorrent";

const __dirname = import.meta.dirname;

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT             = Number(process.env.PORT) || 3000;
const PERSISTENCE_FILE = path.join(process.cwd(), "sessions.json");
const SESSION_TTL_MS   = 2 * 60 * 60 * 1000;  // 2 h idle → expire
const STALL_TIMEOUT_MS = 3 * 60 * 1000;        // 3 min stall → re-add torrent

// ---------------------------------------------------------------------------
// Core setup
// ---------------------------------------------------------------------------

const app    = express();
const client = new WebTorrent();
const upload = multer({ dest: path.join(os.tmpdir(), "seedstream-uploads") });

app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "public")));

// ---------------------------------------------------------------------------
// Session store
//
// Shape: Map<sessionId, {
//   torrent       : WebTorrent.Torrent | null,
//   addedAt       : number | null,
//   lastActivity  : number,
//   source        : "magnet" | "torrent-file" | null,
//   magnetURI     : string | null,
//   _stallSince   : number | null,   (internal stall tracking)
// }>
// ---------------------------------------------------------------------------

const sessions = new Map();

// --- Session identity helpers -----------------------------------------------

function createSessionId() {
  return crypto.randomBytes(24).toString("hex");
}

function getOrCreateSessionId(req, res) {
  const cookieHeader = req.headers.cookie || "";
  const match = cookieHeader.match(/(?:^|;\s*)tbsid=([a-zA-Z0-9]+)/);
  if (match) return match[1];

  const id = createSessionId();
  res.setHeader("Set-Cookie", `tbsid=${id}; Path=/; HttpOnly; SameSite=Lax`);
  return id;
}

function getSessionState(sessionId) {
  if (!sessions.has(sessionId)) {
    sessions.set(sessionId, {
      torrent:      null,
      addedAt:      null,
      lastActivity: Date.now(),
      source:       null,
      magnetURI:    null,
      _stallSince:  null,
    });
  }
  return sessions.get(sessionId);
}

function touchSession(sessionId) {
  const state = sessions.get(sessionId);
  if (state) state.lastActivity = Date.now();
}

function destroyTorrentForSession(sessionId) {
  const state = sessions.get(sessionId);
  if (!state || !state.torrent) return Promise.resolve();

  const torrent      = state.torrent;
  state.torrent      = null;
  state.addedAt      = null;
  state.source       = null;
  state.magnetURI    = null;
  state._stallSince  = null;

  return new Promise((resolve) => {
    torrent.destroy({ destroyStore: false }, () => resolve());
  });
}

// ---------------------------------------------------------------------------
// Persistence (sessions.json)
//
// Only magnet-backed sessions are persisted; .torrent uploads are ephemeral.
// On startup we re-add every saved magnet so the session is warm when the
// browser reconnects with the same cookie.
// ---------------------------------------------------------------------------

function loadPersistenceFile() {
  try {
    if (!fs.existsSync(PERSISTENCE_FILE)) return {};
    return JSON.parse(fs.readFileSync(PERSISTENCE_FILE, "utf8"));
  } catch {
    return {};
  }
}

function savePersistence() {
  const data = {};
  for (const [id, state] of sessions.entries()) {
    if (state.magnetURI) {
      data[id] = {
        magnetURI:    state.magnetURI,
        addedAt:      state.addedAt,
        lastActivity: state.lastActivity,
      };
    }
  }
  try {
    fs.writeFileSync(PERSISTENCE_FILE, JSON.stringify(data, null, 2));
  } catch (err) {
    console.warn("[persist] Could not save sessions:", err.message);
  }
}

async function restorePersistence() {
  const data = loadPersistenceFile();
  const now  = Date.now();

  for (const [sessionId, saved] of Object.entries(data)) {
    if (now - (saved.lastActivity || 0) > SESSION_TTL_MS) {
      console.log(`[persist] Skipping expired session ${sessionId.slice(0, 8)}`);
      continue;
    }
    try {
      console.log(`[persist] Restoring session ${sessionId.slice(0, 8)}`);
      const state       = getSessionState(sessionId);
      state.lastActivity = saved.lastActivity || now;

      const torrent = client.add(saved.magnetURI, {
        path: path.join(os.tmpdir(), `seedstream-${sessionId}`),
      });

      state.torrent   = torrent;
      state.addedAt   = saved.addedAt || now;
      state.source    = "magnet";
      state.magnetURI = saved.magnetURI;

      torrent.on("error", (err) => {
        console.error(`[torrent][${sessionId.slice(0, 8)}] ${err.message}`);
      });
    } catch (err) {
      console.warn(`[persist] Could not restore ${sessionId.slice(0, 8)}: ${err.message}`);
    }
  }
}

// ---------------------------------------------------------------------------
// File classification helpers
// ---------------------------------------------------------------------------

function isVideoFile(name) {
  return [".mp4", ".webm", ".mkv", ".mov", ".m4v", ".avi"].some((ext) =>
    name.toLowerCase().endsWith(ext)
  );
}

function isSubtitleFile(name) {
  const lower = name.toLowerCase();
  return lower.endsWith(".vtt") || lower.endsWith(".srt");
}

function getMimeType(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "video/mp4";
  if (lower.endsWith(".webm"))                          return "video/webm";
  if (lower.endsWith(".mov"))                           return "video/quicktime";
  if (lower.endsWith(".mkv"))                           return "video/x-matroska";
  if (lower.endsWith(".avi"))                           return "video/x-msvideo";
  if (lower.endsWith(".vtt"))                           return "text/vtt; charset=utf-8";
  if (lower.endsWith(".srt"))                           return "application/x-subrip; charset=utf-8";
  return "application/octet-stream";
}

function isLikelyBrowserPlayable(name) {
  const lower = name.toLowerCase();
  return lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".m4v");
}

// "high" = broad browser support, "medium" = patchy, "low" = unlikely
function getCompatibilityLevel(name) {
  const lower = name.toLowerCase();
  if (lower.endsWith(".mp4") || lower.endsWith(".m4v")) return "high";
  if (lower.endsWith(".webm"))                          return "high";
  if (lower.endsWith(".mov"))                           return "medium";
  if (lower.endsWith(".mkv"))                           return "low";
  if (lower.endsWith(".avi"))                           return "low";
  return "unknown";
}

// ---------------------------------------------------------------------------
// Torrent summary (API response shape)
// ---------------------------------------------------------------------------

function torrentSummary(torrent) {
  const files = torrent.files.map((file, index) => ({
    index,
    name:           file.name,
    length:         file.length,
    isVideo:        isVideoFile(file.name),
    isSubtitle:     isSubtitleFile(file.name),
    browserPlayable: isLikelyBrowserPlayable(file.name),
    compatibility:  getCompatibilityLevel(file.name),
    mime:           getMimeType(file.name),
  }));

  return {
    infoHash:      torrent.infoHash,
    name:          torrent.name,
    magnetURI:     torrent.magnetURI,
    progress:      Number((torrent.progress * 100).toFixed(2)),
    downloaded:    torrent.downloaded,
    uploaded:      torrent.uploaded,
    downloadSpeed: torrent.downloadSpeed,
    uploadSpeed:   torrent.uploadSpeed,
    numPeers:      torrent.numPeers,
    ready:         torrent.ready,
    done:          torrent.done,
    files,
  };
}

// ---------------------------------------------------------------------------
// Subtitle helpers
// ---------------------------------------------------------------------------

function srtToVtt(srt) {
  const body = srt
    .replace(/\r+/g, "")
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2");
  return `WEBVTT\n\n${body}`;
}

/**
 * Compute a 0–1 similarity score between two filenames (extension stripped).
 * Used for subtitle auto-matching.
 */
function nameSimilarity(a, b) {
  const strip = (s) => s.replace(/\.[^.]+$/, "").toLowerCase();
  const sa = strip(a);
  const sb = strip(b);
  if (sa === sb) return 1;
  if (sa.includes(sb) || sb.includes(sa)) return 0.8;

  let common = 0;
  const min = Math.min(sa.length, sb.length);
  while (common < min && sa[common] === sb[common]) common++;
  return common / Math.max(sa.length, sb.length);
}

// ---------------------------------------------------------------------------
// Misc request helpers
// ---------------------------------------------------------------------------

function sanitizeMagnet(input) {
  if (typeof input !== "string") return "";
  return input.trim();
}

function waitForMetadata(torrent, timeoutMs = 25000) {
  return new Promise((resolve, reject) => {
    if (torrent.ready) return resolve();

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out while fetching torrent metadata."));
    }, timeoutMs);

    function onReady()    { cleanup(); resolve(); }
    function onError(err) { cleanup(); reject(err); }
    function cleanup() {
      clearTimeout(timer);
      torrent.removeListener("metadata", onReady);
      torrent.removeListener("ready",    onReady);
      torrent.removeListener("error",    onError);
    }

    torrent.once("metadata", onReady);
    torrent.once("ready",    onReady);
    torrent.once("error",    onError);
  });
}

function getFileFromTorrentOrThrow(torrent, fileIndex) {
  const index = Number(fileIndex);
  if (!Number.isInteger(index) || index < 0 || index >= torrent.files.length) {
    throw new Error("Invalid file index.");
  }
  return torrent.files[index];
}

/**
 * Pipe a Node.js Readable into an Express response.
 * Sets provided headers before piping.
 */
function streamNodeReadable(readStream, res, headers) {
  Object.entries(headers).forEach(([k, v]) => res.setHeader(k, v));
  readStream.on("error", (err) => {
    if (!res.headersSent) {
      res.status(500).json({ error: `Stream failed: ${err.message}` });
    } else {
      res.destroy(err);
    }
  });
  readStream.pipe(res);
}

// ---------------------------------------------------------------------------
// Background tasks
// ---------------------------------------------------------------------------

/**
 * Stall recovery: if a torrent has had 0 speed + 0 peers for STALL_TIMEOUT_MS,
 * destroy it and re-add from its magnet URI.  Only runs for magnet sessions.
 */
function checkAndRecoverStalledTorrents() {
  const now = Date.now();

  for (const [sessionId, state] of sessions.entries()) {
    const { torrent } = state;
    if (!torrent || torrent.done || !state.magnetURI) continue;

    const isStalled = torrent.downloadSpeed === 0 && torrent.numPeers === 0;

    if (!isStalled) {
      state._stallSince = null;
      continue;
    }

    if (!state._stallSince) {
      state._stallSince = now;
      continue;
    }

    if (now - state._stallSince < STALL_TIMEOUT_MS) continue;

    // Trigger recovery
    console.log(`[recovery] Reconnecting stalled torrent for ${sessionId.slice(0, 8)}`);
    state._stallSince = null;
    const magnetURI = state.magnetURI;

    destroyTorrentForSession(sessionId)
      .then(() => {
        const newTorrent = client.add(magnetURI, {
          path: path.join(os.tmpdir(), `seedstream-${sessionId}`),
        });
        state.torrent   = newTorrent;
        state.addedAt   = Date.now();
        state.source    = "magnet";
        state.magnetURI = magnetURI;
        newTorrent.on("error", (err) => {
          console.error(`[recovery][torrent] ${err.message}`);
        });
      })
      .catch((err) => console.error("[recovery] Failed:", err.message));
  }
}

/** Remove sessions that have been idle longer than SESSION_TTL_MS. */
function cleanupExpiredSessions() {
  const now     = Date.now();
  const expired = [];

  for (const [sessionId, state] of sessions.entries()) {
    if (now - state.lastActivity > SESSION_TTL_MS) expired.push(sessionId);
  }

  for (const sessionId of expired) {
    console.log(`[cleanup] Expiring idle session ${sessionId.slice(0, 8)}`);
    destroyTorrentForSession(sessionId).catch(() => {});
    sessions.delete(sessionId);
  }

  if (expired.length > 0) savePersistence();
}

// ---------------------------------------------------------------------------
// Routes — session management
// ---------------------------------------------------------------------------

app.get("/api/health", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);
  res.json({ ok: true, hasTorrent: !!state.torrent });
});

app.post("/api/load-magnet", async (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  const state     = getSessionState(sessionId);

  try {
    const magnetURI = sanitizeMagnet(req.body?.magnetURI);
    if (!magnetURI || !magnetURI.startsWith("magnet:?")) {
      return res.status(400).json({ error: "Invalid magnet URI." });
    }

    await destroyTorrentForSession(sessionId);

    const torrent = client.add(magnetURI, {
      path: path.join(os.tmpdir(), `seedstream-${sessionId}`),
    });

    state.torrent      = torrent;
    state.addedAt      = Date.now();
    state.lastActivity = Date.now();
    state.source       = "magnet";
    state.magnetURI    = magnetURI;

    torrent.on("error", (err) => {
      console.error(`[torrent][${sessionId.slice(0, 8)}] ${err.message}`);
    });

    await waitForMetadata(torrent);
    savePersistence();
    res.json({ ok: true, torrent: torrentSummary(torrent) });
  } catch (err) {
    await destroyTorrentForSession(sessionId).catch(() => {});
    res.status(500).json({ error: err.message || "Failed to load magnet." });
  }
});

app.post("/api/load-torrent-file", upload.single("torrent"), async (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  const state     = getSessionState(sessionId);

  try {
    if (!req.file) {
      return res.status(400).json({ error: "No .torrent file uploaded." });
    }

    await destroyTorrentForSession(sessionId);

    const torrentPath = req.file.path;
    const torrent = client.add(torrentPath, {
      path: path.join(os.tmpdir(), `seedstream-${sessionId}`),
    });

    state.torrent      = torrent;
    state.addedAt      = Date.now();
    state.lastActivity = Date.now();
    state.source       = "torrent-file";

    torrent.on("error", (err) => {
      console.error(`[torrent][${sessionId.slice(0, 8)}] ${err.message}`);
    });

    await waitForMetadata(torrent);

    // Save the generated magnet so the session can be persisted
    state.magnetURI = torrent.magnetURI;

    fs.unlink(torrentPath, () => {});
    savePersistence();
    res.json({ ok: true, torrent: torrentSummary(torrent) });
  } catch (err) {
    if (req.file?.path) fs.unlink(req.file.path, () => {});
    await destroyTorrentForSession(sessionId).catch(() => {});
    res.status(500).json({ error: err.message || "Failed to load torrent file." });
  }
});

app.get("/api/status", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);

  if (!state.torrent) return res.json({ ok: true, active: false });
  res.json({ ok: true, active: true, torrent: torrentSummary(state.torrent) });
});

app.post("/api/unload", async (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  await destroyTorrentForSession(sessionId);
  savePersistence();
  res.json({ ok: true });
});

// ---------------------------------------------------------------------------
// Routes — file metadata
// ---------------------------------------------------------------------------

app.get("/api/file/:index/meta", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);

  try {
    if (!state.torrent) return res.status(404).json({ error: "No active torrent session." });

    const file  = getFileFromTorrentOrThrow(state.torrent, req.params.index);
    const index = Number(req.params.index);

    res.json({
      ok: true,
      file: {
        index,
        name:           file.name,
        length:         file.length,
        mime:           getMimeType(file.name),
        isVideo:        isVideoFile(file.name),
        isSubtitle:     isSubtitleFile(file.name),
        browserPlayable: isLikelyBrowserPlayable(file.name),
        compatibility:  getCompatibilityLevel(file.name),
      },
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * GET /api/auto-select
 * Returns the index of the largest browser-playable video in the active torrent.
 * Falls back to largest video of any type if no browser-playable files exist.
 */
app.get("/api/auto-select", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);

  if (!state.torrent) return res.status(404).json({ error: "No active torrent session." });

  const videos = state.torrent.files
    .map((file, index) => ({
      index,
      name:           file.name,
      length:         file.length,
      isVideo:        isVideoFile(file.name),
      browserPlayable: isLikelyBrowserPlayable(file.name),
    }))
    .filter((f) => f.isVideo);

  if (!videos.length) return res.json({ ok: true, index: null, reason: "No video files found." });

  const playable   = videos.filter((f) => f.browserPlayable);
  const candidates = playable.length ? playable : videos;
  candidates.sort((a, b) => b.length - a.length);
  const best = candidates[0];

  res.json({ ok: true, index: best.index, name: best.name, browserPlayable: best.browserPlayable });
});

/**
 * GET /api/subtitle-match/:videoIndex
 * Returns the subtitle file index whose name is most similar to the video file name.
 * Similarity threshold: 0.3 (returns null if no close match).
 */
app.get("/api/subtitle-match/:videoIndex", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);

  try {
    if (!state.torrent) return res.status(404).json({ error: "No active torrent session." });

    const videoFile = getFileFromTorrentOrThrow(state.torrent, req.params.videoIndex);

    const subtitles = state.torrent.files
      .map((file, index) => ({ index, name: file.name }))
      .filter((f) => isSubtitleFile(f.name));

    if (!subtitles.length) return res.json({ ok: true, index: null, reason: "No subtitle files found." });

    const scored = subtitles
      .map((sub) => ({ ...sub, score: nameSimilarity(videoFile.name, sub.name) }))
      .sort((a, b) => b.score - a.score);

    const best = scored[0];
    if (best.score < 0.3) return res.json({ ok: true, index: null, reason: "No close subtitle match." });

    res.json({ ok: true, index: best.index, name: best.name, score: best.score });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Routes — streaming
// ---------------------------------------------------------------------------

/**
 * GET /stream/:index
 * Streams torrent file bytes with HTTP Range support (seek-safe).
 */
app.get("/stream/:index", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);

  try {
    if (!state.torrent) return res.status(404).json({ error: "No active torrent session." });

    const file  = getFileFromTorrentOrThrow(state.torrent, req.params.index);
    const total = file.length;
    const mime  = getMimeType(file.name);
    const range = req.headers.range;

    if (!range) {
      res.status(200);
      return streamNodeReadable(file.createReadStream(), res, {
        "Content-Type":   mime,
        "Content-Length": total,
        "Accept-Ranges":  "bytes",
        "Cache-Control":  "no-store",
      });
    }

    const match = range.match(/bytes=(\d*)-(\d*)/);
    if (!match) return res.status(416).send("Invalid Range");

    const start = match[1] === "" ? 0       : parseInt(match[1], 10);
    let   end   = match[2] === "" ? total - 1 : parseInt(match[2], 10);

    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      return res.status(416).send("Range Not Satisfiable");
    }

    end = Math.min(end, total - 1);

    res.status(206);
    return streamNodeReadable(file.createReadStream({ start, end }), res, {
      "Content-Range":  `bytes ${start}-${end}/${total}`,
      "Accept-Ranges":  "bytes",
      "Content-Length": end - start + 1,
      "Content-Type":   mime,
      "Cache-Control":  "no-store",
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

/**
 * GET /subtitle/:index
 * Streams a subtitle file, converting SRT → WebVTT automatically.
 */
app.get("/subtitle/:index", (req, res) => {
  const sessionId = getOrCreateSessionId(req, res);
  touchSession(sessionId);
  const state = getSessionState(sessionId);

  try {
    if (!state.torrent) return res.status(404).json({ error: "No active torrent session." });

    const file  = getFileFromTorrentOrThrow(state.torrent, req.params.index);
    const lower = file.name.toLowerCase();

    if (!isSubtitleFile(lower)) {
      return res.status(400).json({ error: "Selected file is not a subtitle." });
    }

    const chunks = [];
    const stream = file.createReadStream();

    stream.on("data",  (chunk) => chunks.push(chunk));
    stream.on("error", (err)   => {
      if (!res.headersSent) res.status(500).json({ error: err.message });
    });
    stream.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");

      if (lower.endsWith(".vtt")) {
        res.setHeader("Content-Type", "text/vtt; charset=utf-8");
        return res.send(raw);
      }
      if (lower.endsWith(".srt")) {
        res.setHeader("Content-Type", "text/vtt; charset=utf-8");
        return res.send(srtToVtt(raw));
      }

      res.status(400).json({ error: "Unsupported subtitle format." });
    });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

// ---------------------------------------------------------------------------
// Background task intervals
// ---------------------------------------------------------------------------

setInterval(cleanupExpiredSessions,        10 * 60 * 1000);  // every 10 min
setInterval(checkAndRecoverStalledTorrents, 30 * 1000);       // every 30 s

// ---------------------------------------------------------------------------
// WebTorrent global error handler
// ---------------------------------------------------------------------------

client.on("error", (err) => {
  console.error("[webtorrent]", err.message);
});

// ---------------------------------------------------------------------------
// Graceful shutdown (SIGINT / Ctrl-C)
// ---------------------------------------------------------------------------

process.on("SIGINT", async () => {
  console.log("\n[shutdown] Saving state and closing torrents...");
  try {
    savePersistence();
    await Promise.allSettled([...sessions.keys()].map(destroyTorrentForSession));
    client.destroy(() => process.exit(0));
  } catch {
    process.exit(1);
  }
});

// ---------------------------------------------------------------------------
// Start server (after restoring persisted sessions)
// ---------------------------------------------------------------------------

restorePersistence().then(() => {
  app.listen(PORT, () => {
    console.log(`SeedStream running on http://localhost:${PORT}`);
    console.log(`Session TTL: ${SESSION_TTL_MS / 3_600_000}h idle`);
  });
});
