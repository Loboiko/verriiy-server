import express from "express";
import cors from "cors";
import { execFile } from "child_process";
import { promisify } from "util";
import fs from "fs";
import path from "path";

const execFileAsync = promisify(execFile);
const app = express();
const PORT = process.env.PORT || 3000;
const CACHE_DIR = "/tmp/verriiy_cache";

if (!fs.existsSync(CACHE_DIR)) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
}

app.use(cors());
app.use(express.json());

const AUDIUS_HOSTS = [
  "https://discoveryprovider.audius.co",
  "https://discoveryprovider2.audius.co",
  "https://discoveryprovider3.audius.co"
];

const YTDLP_COMMON_ARGS = [
  "--no-warnings",
  "--no-playlist",
  "--no-check-certificates"
];

const inFlightDownloads = new Map();

function getYtDlpBin() {
  if (fs.existsSync("./yt-dlp")) return "./yt-dlp";
  return "yt-dlp";
}

async function checkYtDlpAvailable() {
  const bin = getYtDlpBin();
  try {
    const { stdout } = await execFileAsync(bin, ["--version"], { timeout: 5000 });
    return { ok: true, version: String(stdout || "").trim() };
  } catch (e) {
    return { ok: false, version: null };
  }
}

async function fetchWithTimeout(url, options = {}, ms = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function cleanupOldCache() {
  try {
    const files = fs.readdirSync(CACHE_DIR);
    if (files.length <= 80) return;
    const stats = files
      .map((f) => {
        const full = path.join(CACHE_DIR, f);
        return { full, mtime: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => a.mtime - b.mtime);

    for (const item of stats.slice(0, stats.length - 60)) {
      try { fs.unlinkSync(item.full); } catch (e) {}
    }
  } catch (e) {}
}

async function ensureYouTubeCachedFile(videoId) {
  const safeId = videoId.replace(/[^a-zA-Z0-9_-]/g, "_");
  const existingFile = fs
    .readdirSync(CACHE_DIR)
    .find((f) => f.startsWith(`${safeId}.`) && !f.endsWith(".part") && !f.endsWith(".ytdl"));

  if (existingFile) {
    const fullPath = path.join(CACHE_DIR, existingFile);
    if (fs.statSync(fullPath).size > 10240) {
      return fullPath;
    }
  }

  if (inFlightDownloads.has(safeId)) {
    return await inFlightDownloads.get(safeId);
  }

  const downloadPromise = (async () => {
    const bin = getYtDlpBin();
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
    const outTemplate = path.join(CACHE_DIR, `${safeId}.%(ext)s`);

    await execFileAsync(
      bin,
      [
        "-f",
        "bestaudio[ext=m4a]/bestaudio/best",
        "-o",
        outTemplate,
        ...YTDLP_COMMON_ARGS,
        watchUrl
      ],
      { timeout: 30000, maxBuffer: 10 * 1024 * 1024 }
    );

    const downloaded = fs
      .readdirSync(CACHE_DIR)
      .find((f) => f.startsWith(`${safeId}.`) && !f.endsWith(".part") && !f.endsWith(".ytdl"));

    if (!downloaded) {
      throw new Error("Downloaded file not found");
    }

    cleanupOldCache();
    return path.join(CACHE_DIR, downloaded);
  })().finally(() => {
    inFlightDownloads.delete(safeId);
  });

  inFlightDownloads.set(safeId, downloadPromise);
  return await downloadPromise;
}

async function searchWithYtDlp(queryStr, limit = 15) {
  const bin = getYtDlpBin();
  try {
    const { stdout } = await execFileAsync(
      bin,
      [
        `ytsearch${limit}:${queryStr}`,
        "--dump-single-json",
        "--flat-playlist",
        "--skip-download",
        ...YTDLP_COMMON_ARGS
      ],
      { timeout: 15000, maxBuffer: 10 * 1024 * 1024 }
    );
    const data = JSON.parse(stdout);
    const entries = Array.isArray(data?.entries) ? data.entries : [];
    return entries
      .filter((e) => e && (e.id || e.url))
      .map((e, idx) => {
        const videoId = e.id || `idx_${idx}`;
        return {
          id: `yt_${encodeURIComponent(videoId)}`,
          title: e.title || "Без названия",
          artist: e.uploader || e.channel || "Исполнитель",
          duration: Math.round(Number(e.duration || 180)),
          artwork: Array.isArray(e.thumbnails) && e.thumbnails.length
            ? e.thumbnails[e.thumbnails.length - 1].url
            : "",
          streamUrl: `/api/stream?id=yt_${encodeURIComponent(videoId)}`
        };
      });
  } catch (e) {
    return [];
  }
}

async function searchAudius(queryStr) {
  for (const host of AUDIUS_HOSTS) {
    try {
      const res = await fetchWithTimeout(
        `${host}/v1/tracks/search?query=${encodeURIComponent(queryStr)}&limit=20&app_name=verriiy`,
        {},
        5000
      );
      if (!res.ok) continue;
      const json = await res.json();
      const list = Array.isArray(json.data) ? json.data : [];
      const tracks = list
        .filter((it) => it && it.id && it.is_streamable !== false && Number(it.duration || 0) >= 30)
        .map((it) => ({
          id: "aud_" + it.id,
          title: it.title || "Без названия",
          artist: it.user?.name || "Исполнитель",
          duration: Math.round(Number(it.duration)),
          artwork: it.artwork ? (it.artwork["480x480"] || it.artwork["150x150"] || "") : "",
          streamUrl: `/api/stream?id=aud_${encodeURIComponent(it.id)}`
        }));
      if (tracks.length > 0) return tracks;
    } catch (e) {}
  }
  return [];
}

async function searchArchive(queryStr) {
  try {
    const q = encodeURIComponent(`(${queryStr}) AND mediatype:audio AND format:(MP3 OR OGG OR M4A)`);
    const url = `https://archive.org/advancedsearch.php?q=${q}&fl[]=identifier,title,creator&rows=12&page=1&output=json`;
    const res = await fetchWithTimeout(url, {}, 5000);
    if (!res.ok) return [];
    const json = await res.json();
    const docs = json?.response?.docs || [];
    const results = [];

    for (const doc of docs.slice(0, 6)) {
      if (!doc.identifier) continue;
      try {
        const metaRes = await fetchWithTimeout(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`,
          {},
          4000
        );
        if (!metaRes.ok) continue;
        const meta = await metaRes.json();
        const files = Array.isArray(meta.files) ? meta.files : [];
        const audioFile = files.find((f) =>
          f && f.name && /\.(mp3|m4a|ogg)$/i.test(f.name) && Number(f.length || 0) > 200000
        );
        if (!audioFile) continue;

        const durSec = Math.round(parseFloat(audioFile.length || 180)) || 180;
        const compositeId = encodeURIComponent(`${doc.identifier}::${audioFile.name}`);
        results.push({
          id: "arc_" + compositeId,
          title: audioFile.title || doc.title || audioFile.name.replace(/\.[^/.]+$/, ""),
          artist: Array.isArray(doc.creator) ? doc.creator[0] : (doc.creator || "Исполнитель"),
          duration: durSec,
          artwork: `https://archive.org/services/img/${encodeURIComponent(doc.identifier)}`,
          streamUrl: `/api/stream?id=arc_${compositeId}`
        });
      } catch (e) {}
    }

    return results;
  } catch (e) {
    return [];
  }
}

app.get("/api/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) {
      return res.json({ tracks: [] });
    }

    const words = q.split(/\s+/).filter(Boolean);
    const altQuery = words.length > 1 ? words[0] : "";

    const [ytList, audMain, arcMain, audAlt] = await Promise.all([
      searchWithYtDlp(q, 15),
      searchAudius(q),
      searchArchive(q),
      altQuery ? searchAudius(altQuery) : Promise.resolve([])
    ]);

    const seen = new Set();
    const merged = [];
    for (const item of [...ytList, ...audMain, ...arcMain, ...audAlt]) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }

    res.json({ tracks: merged.slice(0, 35) });
  } catch (err) {
    res.status(500).json({ tracks: [], error: err.message });
  }
});

app.get("/api/health", async (req, res) => {
  const ytdlp = await checkYtDlpAvailable();
  res.json({
    status: "ok",
    service: "verriiy-audio-server",
    ytdlp
  });
});

async function pipeUpstreamAudio(upstreamUrl, req, res) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
  };
  if (req.headers.range) {
    headers.Range = req.headers.range;
  }

  const audioResp = await fetchWithTimeout(upstreamUrl, { headers, redirect: "follow" }, 12000);
  if (!audioResp.ok && audioResp.status !== 206) {
    return false;
  }

  res.status(audioResp.status);
  res.setHeader("Content-Type", audioResp.headers.get("content-type") || "audio/mp4");
  res.setHeader("Accept-Ranges", "bytes");
  res.setHeader("Cache-Control", "no-store");
  if (audioResp.headers.get("content-length")) {
    res.setHeader("Content-Length", audioResp.headers.get("content-length"));
  }
  if (audioResp.headers.get("content-range")) {
    res.setHeader("Content-Range", audioResp.headers.get("content-range"));
  }

  if (!audioResp.body) {
    res.end();
    return true;
  }

  const reader = audioResp.body.getReader();
  req.on("close", () => {
    try { reader.cancel(); } catch (e) {}
  });

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.byteLength) {
      res.write(Buffer.from(value));
    }
  }
  res.end();
  return true;
}

app.get("/api/stream", async (req, res) => {
  try {
    const rawId = String(req.query.id || "").trim();
    if (!rawId) {
      return res.status(400).send("Missing id");
    }

    if (rawId.startsWith("yt_")) {
      const videoId = decodeURIComponent(rawId.slice(3));
      const filePath = await ensureYouTubeCachedFile(videoId);
      const ext = path.extname(filePath).toLowerCase();
      const mimeMap = {
        ".m4a": "audio/mp4",
        ".mp4": "audio/mp4",
        ".webm": "audio/webm",
        ".opus": "audio/ogg",
        ".ogg": "audio/ogg",
        ".mp3": "audio/mpeg"
      };
      res.setHeader("Content-Type", mimeMap[ext] || "audio/mp4");
      res.setHeader("Cache-Control", "public, max-age=3600");
      return res.sendFile(filePath);
    }

    if (rawId.startsWith("aud_")) {
      const audId = rawId.slice(4);
      for (const host of AUDIUS_HOSTS) {
        try {
          const candidateUrl = `${host}/v1/tracks/${encodeURIComponent(audId)}/stream?app_name=verriiy`;
          const ok = await pipeUpstreamAudio(candidateUrl, req, res);
          if (ok) return;
        } catch (e) {}
      }
      return res.status(502).send("Upstream stream unavailable");
    }

    if (rawId.startsWith("arc_")) {
      const decoded = decodeURIComponent(rawId.slice(4));
      const [identifier, fileName] = decoded.split("::");
      if (!identifier || !fileName) {
        return res.status(400).send("Invalid archive id");
      }
      const upstreamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(fileName)}`;
      const ok = await pipeUpstreamAudio(upstreamUrl, req, res);
      if (!ok) {
        return res.status(502).send("Upstream stream unavailable");
      }
      return;
    }

    return res.status(400).send("Unsupported track id");
  } catch (err) {
    console.error("Stream error:", err?.message || err);
    if (!res.headersSent) {
      res.status(500).send("Stream error");
    } else {
      res.end();
    }
  }
});

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "verriiy-audio-server" });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
