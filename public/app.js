"use strict";

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------

const magnetInput      = document.getElementById("magnetInput");
const loadMagnetBtn    = document.getElementById("loadMagnetBtn");
const unloadBtn        = document.getElementById("unloadBtn");
const torrentFileInput = document.getElementById("torrentFileInput");
const uploadTorrentBtn = document.getElementById("uploadTorrentBtn");

const statusBox      = document.getElementById("statusBox");
const progressWrap   = document.getElementById("progressWrap");
const progressBar    = document.getElementById("progressBar");
const progressLabel  = document.getElementById("progressLabel");
const stats          = document.getElementById("stats");
const autoSelectHint = document.getElementById("autoSelectHint");
const fileList       = document.getElementById("fileList");

const videoPlayer   = document.getElementById("videoPlayer");
const playerInfo    = document.getElementById("playerInfo");
const subtitleSelect = document.getElementById("subtitleSelect");
const loadSubtitleBtn = document.getElementById("loadSubtitleBtn");
const subtitleHint  = document.getElementById("subtitleHint");

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let currentTorrent     = null;
let selectedVideoIndex = null;
let subtitleFiles      = [];
let pollHandle         = null;

// ---------------------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------------------

function setStatus(message, type = "") {
  statusBox.className = `status ${type}`.trim();
  statusBox.textContent = message;
}

function showHint(el, text) {
  el.textContent = text;
  el.classList.remove("hidden");
}

function hideHint(el) {
  el.classList.add("hidden");
  el.textContent = "";
}

function setProgress(pct) {
  if (pct >= 100) {
    progressWrap.classList.add("hidden");
    return;
  }
  progressWrap.classList.remove("hidden");
  const clamped = Math.min(100, Math.max(0, pct));
  progressBar.style.width = `${clamped}%`;
  progressLabel.textContent = `${clamped.toFixed(1)}%`;
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes, i = 0;
  while (value >= 1024 && i < units.length - 1) { value /= 1024; i++; }
  return `${value.toFixed(value >= 100 || i === 0 ? 0 : 2)} ${units[i]}`;
}

function formatSpeed(bps) {
  return `${formatBytes(bps)}/s`;
}

function escapeHtml(v) {
  return String(v)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

// ---------------------------------------------------------------------------
// Network helpers
// ---------------------------------------------------------------------------

async function jsonFetch(url, options = {}) {
  const res = await fetch(url, options);
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  if (!res.ok) throw new Error(data?.error || `Request failed: ${res.status}`);
  return data;
}

// ---------------------------------------------------------------------------
// Stats rendering
// ---------------------------------------------------------------------------

function renderStats(torrent) {
  if (!torrent) { stats.innerHTML = ""; setProgress(0); return; }

  setProgress(torrent.progress);

  stats.innerHTML = `
    <div class="stat"><span>Name</span><strong>${escapeHtml(torrent.name || "Unknown")}</strong></div>
    <div class="stat"><span>Progress</span><strong>${torrent.progress}%</strong></div>
    <div class="stat"><span>Peers</span><strong>${torrent.numPeers}</strong></div>
    <div class="stat"><span>Download</span><strong>${formatSpeed(torrent.downloadSpeed)}</strong></div>
    <div class="stat"><span>Upload</span><strong>${formatSpeed(torrent.uploadSpeed)}</strong></div>
    <div class="stat"><span>Downloaded</span><strong>${formatBytes(torrent.downloaded)}</strong></div>
    <div class="stat"><span>Info Hash</span><strong class="mono">${escapeHtml(torrent.infoHash || "—")}</strong></div>
    <div class="stat"><span>Ready</span><strong>${torrent.ready ? "Yes" : "No"}</strong></div>
  `;
}

// ---------------------------------------------------------------------------
// File list rendering
// ---------------------------------------------------------------------------

function rebuildSubtitleOptions(files) {
  subtitleFiles = files.filter((f) => f.isSubtitle);
  subtitleSelect.innerHTML = `<option value="">None</option>`;
  for (const f of subtitleFiles) {
    const opt = document.createElement("option");
    opt.value = String(f.index);
    opt.textContent = f.name;
    subtitleSelect.appendChild(opt);
  }
}

function compatBadgeClass(level) {
  if (level === "high")   return "badge badge-ok";
  if (level === "medium") return "badge badge-warn";
  if (level === "low")    return "badge badge-danger";
  return "badge";
}

function renderFiles(files) {
  if (!files || !files.length) {
    fileList.className = "file-list empty";
    fileList.textContent = "No files found.";
    rebuildSubtitleOptions([]);
    return;
  }

  fileList.className = "file-list";
  rebuildSubtitleOptions(files);

  fileList.innerHTML = files.map((file) => {
    const badges = [];
    if (file.isVideo)    badges.push(`<span class="${compatBadgeClass(file.compatibility)}">${escapeHtml(file.compatibility || "video")}</span>`);
    if (file.isSubtitle) badges.push(`<span class="badge">subtitle</span>`);
    if (file.browserPlayable) badges.push(`<span class="badge badge-ok">browser-ok</span>`);

    const selected = selectedVideoIndex === file.index ? "selected" : "";

    return `
      <div class="file-item ${selected}">
        <div class="file-main">
          <div class="file-name">${escapeHtml(file.name)}</div>
          <div class="file-meta">
            ${formatBytes(file.length)}
            ${badges.join("")}
          </div>
        </div>
        <div class="file-actions">
          ${file.isVideo ? `<button data-play="${file.index}">Play</button>` : ""}
        </div>
      </div>
    `;
  }).join("");

  for (const btn of fileList.querySelectorAll("button[data-play]")) {
    btn.addEventListener("click", () => playVideo(Number(btn.getAttribute("data-play"))));
  }
}

function updateUI(torrent) {
  currentTorrent = torrent;
  renderStats(torrent);
  renderFiles(torrent?.files || []);
}

// ---------------------------------------------------------------------------
// Auto-select best video + subtitle
// ---------------------------------------------------------------------------

async function autoSelectBestVideo() {
  try {
    const data = await jsonFetch("/api/auto-select");
    if (data.index === null) return;

    showHint(autoSelectHint, `Auto-selected: ${data.name}${data.browserPlayable ? "" : " (may not play in all browsers)"}`);
    await playVideo(data.index);
    await autoMatchSubtitle(data.index);
  } catch (err) {
    console.warn("[auto-select]", err.message);
  }
}

async function autoMatchSubtitle(videoIndex) {
  try {
    const data = await jsonFetch(`/api/subtitle-match/${videoIndex}`);
    if (data.index === null) return;

    subtitleSelect.value = String(data.index);
    await loadSubtitle();
    showHint(subtitleHint, `Auto-matched subtitle: ${data.name} (score ${(data.score * 100).toFixed(0)}%)`);
  } catch (err) {
    console.warn("[subtitle-match]", err.message);
  }
}

// ---------------------------------------------------------------------------
// Load actions
// ---------------------------------------------------------------------------

async function loadMagnet() {
  const magnetURI = magnetInput.value.trim();
  if (!magnetURI) { setStatus("Paste a magnet link first.", "error"); return; }

  setStatus("Fetching torrent metadata…", "working");
  try {
    const data = await jsonFetch("/api/load-magnet", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ magnetURI }),
    });

    selectedVideoIndex = null;
    hideHint(autoSelectHint);
    hideHint(subtitleHint);
    clearPlayer();
    updateUI(data.torrent);
    setStatus("Torrent loaded.", "ok");
    startPolling();
    await autoSelectBestVideo();
  } catch (err) {
    setStatus(err.message, "error");
  }
}

async function uploadTorrentFile() {
  const file = torrentFileInput.files?.[0];
  if (!file) { setStatus("Choose a .torrent file first.", "error"); return; }

  const form = new FormData();
  form.append("torrent", file);

  setStatus("Uploading torrent file…", "working");
  try {
    const res  = await fetch("/api/load-torrent-file", { method: "POST", body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data?.error || "Upload failed.");

    selectedVideoIndex = null;
    hideHint(autoSelectHint);
    hideHint(subtitleHint);
    clearPlayer();
    updateUI(data.torrent);
    setStatus("Torrent loaded from file.", "ok");
    startPolling();
    await autoSelectBestVideo();
  } catch (err) {
    setStatus(err.message, "error");
  }
}

async function unloadTorrent() {
  try {
    await jsonFetch("/api/unload", { method: "POST" });
    selectedVideoIndex = null;
    currentTorrent     = null;
    stopPolling();
    clearPlayer();
    renderStats(null);
    hideHint(autoSelectHint);
    hideHint(subtitleHint);
    fileList.className   = "file-list empty";
    fileList.textContent = "No torrent loaded.";
    rebuildSubtitleOptions([]);
    progressWrap.classList.add("hidden");
    setStatus("Torrent unloaded.", "ok");
  } catch (err) {
    setStatus(err.message, "error");
  }
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------

function clearPlayer() {
  for (const track of Array.from(videoPlayer.querySelectorAll("track"))) track.remove();
  videoPlayer.pause();
  videoPlayer.removeAttribute("src");
  videoPlayer.load();
  playerInfo.textContent = "Select a video file to begin.";
}

async function playVideo(fileIndex) {
  if (!currentTorrent) return;

  const file = currentTorrent.files.find((f) => f.index === fileIndex);
  if (!file) { setStatus("File not found.", "error"); return; }

  selectedVideoIndex = fileIndex;
  renderFiles(currentTorrent.files);

  videoPlayer.src = `/stream/${fileIndex}`;
  videoPlayer.load();

  const note = file.browserPlayable
    ? "Browser-compatible."
    : "This format may not play in all browsers — MP4/WebM are safest.";

  playerInfo.textContent = `${file.name} • ${note}`;
  setStatus("Streaming…", "ok");

  try { await videoPlayer.play(); } catch { /* autoplay blocked; user can press play */ }
}

async function loadSubtitle() {
  const value = subtitleSelect.value;

  for (const track of Array.from(videoPlayer.querySelectorAll("track"))) track.remove();

  if (!value) { setStatus("Subtitles cleared.", "ok"); return; }

  const selected = subtitleFiles.find((f) => String(f.index) === String(value));
  if (!selected) { setStatus("Subtitle not found.", "error"); return; }

  const track = document.createElement("track");
  track.kind    = "subtitles";
  track.label   = selected.name;
  track.srclang = "en";
  track.src     = `/subtitle/${selected.index}`;
  track.default = true;
  videoPlayer.appendChild(track);

  track.addEventListener("load", () => {
    for (const t of videoPlayer.textTracks) t.mode = "showing";
  });

  setStatus(`Subtitle loaded: ${selected.name}`, "ok");
}

// ---------------------------------------------------------------------------
// Polling
// ---------------------------------------------------------------------------

async function refreshStatus() {
  try {
    const data = await jsonFetch("/api/status");
    if (!data.active) return;

    const prevFiles    = currentTorrent?.files || [];
    const prevSelected = selectedVideoIndex;
    currentTorrent     = data.torrent;

    const filesChanged =
      JSON.stringify(prevFiles.map((f) => [f.index, f.name, f.length])) !==
      JSON.stringify(currentTorrent.files.map((f) => [f.index, f.name, f.length]));

    renderStats(currentTorrent);
    if (filesChanged || prevSelected !== selectedVideoIndex) {
      renderFiles(currentTorrent.files);
    }
  } catch (err) {
    setStatus(err.message, "error");
  }
}

function startPolling() {
  stopPolling();
  pollHandle = setInterval(refreshStatus, 1500);
}

function stopPolling() {
  if (pollHandle) { clearInterval(pollHandle); pollHandle = null; }
}

// ---------------------------------------------------------------------------
// Event bindings
// ---------------------------------------------------------------------------

loadMagnetBtn.addEventListener("click",    loadMagnet);
uploadTorrentBtn.addEventListener("click", uploadTorrentFile);
unloadBtn.addEventListener("click",        unloadTorrent);
loadSubtitleBtn.addEventListener("click",  loadSubtitle);

window.addEventListener("beforeunload", stopPolling);

// ---------------------------------------------------------------------------
// Init — restore existing session on page load
// ---------------------------------------------------------------------------

(async function init() {
  try {
    const data = await jsonFetch("/api/status");
    if (data.active) {
      updateUI(data.torrent);
      setStatus("Active torrent session restored.", "ok");
      startPolling();
    } else {
      setStatus("Idle.", "");
    }
  } catch (err) {
    setStatus(err.message, "error");
  }
})();
