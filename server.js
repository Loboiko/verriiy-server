import express from "express";
import cors from "cors";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

const AUDIUS_HOSTS = [
  "https://discoveryprovider.audius.co",
  "https://discoveryprovider2.audius.co",
  "https://discoveryprovider3.audius.co"
];

// Вспомогательная функция запроса с таймаутом
async function fetchWithTimeout(url, options = {}, ms = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Поиск треков через Audius + Internet Archive (без бинарных утилит)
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

// Поиск треков: GET /api/search?q=...&mode=...
app.get("/api/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    if (!q) {
      return res.json({ tracks: [] });
    }

    // Разбиваем длинные запросы на дополнительные варианты для более широкого поиска
    const words = q.split(/\s+/).filter(Boolean);
    const altQuery = words.length > 1 ? words[0] : "";

    const [audMain, arcMain, audAlt] = await Promise.all([
      searchAudius(q),
      searchArchive(q),
      altQuery ? searchAudius(altQuery) : Promise.resolve([])
    ]);

    const seen = new Set();
    const merged = [];
    for (const item of [...audMain, ...arcMain, ...audAlt]) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }

    res.json({ tracks: merged.slice(0, 35) });
  } catch (err) {
    res.status(500).json({ tracks: [], error: err.message });
  }
});

// Стриминг аудиопотока: GET /api/stream?id=...
app.get("/api/stream", async (req, res) => {
  try {
    const rawId = String(req.query.id || "").trim();
    if (!rawId) {
      return res.status(400).send("Missing id");
    }

    let upstreamUrl = "";
    if (rawId.startsWith("aud_")) {
      const audId = rawId.slice(4);
      upstreamUrl = `${AUDIUS_HOSTS[0]}/v1/tracks/${encodeURIComponent(audId)}/stream?app_name=verriiy`;
    } else if (rawId.startsWith("arc_")) {
      const decoded = decodeURIComponent(rawId.slice(4));
      const [identifier, fileName] = decoded.split("::");
      if (!identifier || !fileName) {
        return res.status(400).send("Invalid archive id");
      }
      upstreamUrl = `https://archive.org/download/${encodeURIComponent(identifier)}/${encodeURIComponent(fileName)}`;
    } else {
      return res.status(400).send("Unsupported track id");
    }

    const headers = {};
    if (req.headers.range) {
      headers.Range = req.headers.range;
    }

    const audioResp = await fetchWithTimeout(upstreamUrl, { headers, redirect: "follow" }, 10000);
    if (!audioResp.ok && audioResp.status !== 206) {
      return res.status(502).send("Upstream stream unavailable");
    }

    res.status(audioResp.status);
    res.setHeader("Content-Type", audioResp.headers.get("content-type") || "audio/mpeg");
    res.setHeader("Accept-Ranges", "bytes");
    res.setHeader("Cache-Control", "no-store");
    if (audioResp.headers.get("content-length")) {
      res.setHeader("Content-Length", audioResp.headers.get("content-length"));
    }
    if (audioResp.headers.get("content-range")) {
      res.setHeader("Content-Range", audioResp.headers.get("content-range"));
    }

    if (!audioResp.body) {
      return res.end();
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
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send("Stream error");
    } else {
      res.end();
    }
  }
});

// Проверка состояния сервера
app.get("/", (req, res) => {
  res.json({ status: "ok", service: "verriiy-audio-server" });
});

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
