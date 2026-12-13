import express from "express";
import cors from "cors";
import { spawn } from "child_process";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());

const AUDIUS_HOSTS = [
  "https://discoveryprovider.audius.co",
  "https://discoveryprovider2.audius.co",
  "https://discoveryprovider3.audius.co"
];

let cachedScClientId = null;
let cachedScClientIdTs = 0;

async function fetchWithTimeout(url, options = {}, ms = 6000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function getSoundCloudClientId(forceRefresh = false) {
  if (!forceRefresh && cachedScClientId && Date.now() - cachedScClientIdTs < 3600 * 1000 * 6) {
    return cachedScClientId;
  }
  try {
    const homeRes = await fetchWithTimeout(
      "https://soundcloud.com",
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
        }
      },
      5000
    );
    if (!homeRes.ok) return cachedScClientId;
    const html = await homeRes.text();
    const scriptUrls = html.match(/https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js/g) || [];
    for (const sUrl of scriptUrls.slice(-10).reverse()) {
      try {
        const jsRes = await fetchWithTimeout(sUrl, {}, 4000);
        if (!jsRes.ok) continue;
        const jsText = await jsRes.text();
        const match = jsText.match(/(?:client_id|clientId)\s*[:=]\s*["']([a-zA-Z0-9]{20,40})["']/);
        if (match && match[1]) {
          cachedScClientId = match[1];
          cachedScClientIdTs = Date.now();
          return cachedScClientId;
        }
      } catch (e) {}
    }
  } catch (e) {}
  return cachedScClientId;
}

async function searchSoundCloud(queryStr, limit = 25) {
  let clientId = await getSoundCloudClientId(false);
  if (!clientId) return [];

  const runQuery = async (cid) => {
    const apiUrl = `https://api-v2.soundcloud.com/search/tracks?q=${encodeURIComponent(queryStr)}&client_id=${encodeURIComponent(cid)}&limit=${limit}&offset=0`;
    return await fetchWithTimeout(
      apiUrl,
      {
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
          Accept: "application/json"
        }
      },
      4500
    );
  };

  try {
    let res = await runQuery(clientId);
    if (res.status === 401 || res.status === 403) {
      clientId = await getSoundCloudClientId(true);
      if (!clientId) return [];
      res = await runQuery(clientId);
    }
    if (!res.ok) return [];
    const data = await res.json();
    const collection = Array.isArray(data.collection) ? data.collection : [];

    return collection
      .filter((t) => {
        if (!t || !t.id || !t.title) return false;
        const durSec = Math.round(Number(t.duration || 0) / 1000);
        const transcodings = t?.media?.transcodings || [];
        return durSec >= 30 && t.policy !== "SNIP" && t.policy !== "BLOCK" && transcodings.length > 0;
      })
      .sort((a, b) => {
        const aProg = (a?.media?.transcodings || []).some((tr) => tr?.format?.protocol === "progressive") ? 1 : 0;
        const bProg = (b?.media?.transcodings || []).some((tr) => tr?.format?.protocol === "progressive") ? 1 : 0;
        return bProg - aProg;
      })
      .map((t) => {
        const durSec = Math.round(Number(t.duration || 0) / 1000);
        const art = (t.artwork_url || t.user?.avatar_url || "").replace("-large", "-t500x500");
        return {
          id: "sc_" + t.id,
          title: t.title,
          artist: t.publisher_metadata?.artist || t.user?.username || "Исполнитель",
          duration: durSec,
          artwork: art,
          streamUrl: `/api/stream?id=sc_${encodeURIComponent(t.id)}`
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
        `${host}/v1/tracks/search?query=${encodeURIComponent(queryStr)}&limit=15&app_name=verriiy`,
        {},
        4500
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
    const url = `https://archive.org/advancedsearch.php?q=${q}&fl[]=identifier,title,creator&rows=8&page=1&output=json`;
    const res = await fetchWithTimeout(url, {}, 4500);
    if (!res.ok) return [];
    const json = await res.json();
    const docs = json?.response?.docs || [];
    const results = [];

    for (const doc of docs.slice(0, 4)) {
      if (!doc.identifier) continue;
      try {
        const metaRes = await fetchWithTimeout(
          `https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`,
          {},
          3500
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
    if (!q) return res.json({ tracks: [] });

    const [scList, audMain, arcMain] = await Promise.all([
      searchSoundCloud(q, 25),
      searchAudius(q),
      searchArchive(q)
    ]);

    const seen = new Set();
    const merged = [];
    for (const item of [...scList, ...audMain, ...arcMain]) {
      if (!item || !item.id || seen.has(item.id)) continue;
      seen.add(item.id);
      merged.push(item);
    }

    res.json({ tracks: merged.slice(0, 35) });
  } catch (err) {
    res.status(500).json({ tracks: [], error: err.message });
  }
});

app.get("/api/health", (req, res) => {
  res.json({
    status: "ok",
    service: "verriiy-audio-server",
    engine: "SoundCloud Progressive+HLS + Audius + Archive"
  });
});

async function pipeUpstreamAudio(upstreamUrl, req, res, extraHeaders = {}) {
  const headers = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
    ...extraHeaders
  };
  if (req.headers.range) {
    headers.Range = req.headers.range;
  }

  const upstream = await fetch(upstreamUrl, { headers, redirect: "follow" });
  if (!upstream.ok && upstream.status !== 206) {
    return false;
  }

  res.status(upstream.status);
  const contentType = upstream.headers.get("content-type") || "audio/mpeg";
  res.setHeader("Content-Type", contentType);
  if (upstream.headers.get("content-length")) {
    res.setHeader("Content-Length", upstream.headers.get("content-length"));
  }
  if (upstream.headers.get("content-range")) {
    res.setHeader("Content-Range", upstream.headers.get("content-range"));
  }
  res.setHeader("Accept-Ranges", "bytes");

  if (!upstream.body) {
    res.end();
    return true;
  }

  const reader = upstream.body.getReader();
  req.on("close", () => {
    reader.cancel().catch(() => {});
  });

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) res.write(Buffer.from(value));
  }
  res.end();
  return true;
}

function streamHlsViaFfmpeg(m3u8Url, req, res) {
  res.status(200);
  res.setHeader("Content-Type", "audio/mpeg");
  res.setHeader("Cache-Control", "no-store");

  const ff = spawn("ffmpeg", [
    "-loglevel", "error",
    "-headers", "Origin: https://soundcloud.com\r\nReferer: https://soundcloud.com/\r\n",
    "-i", m3u8Url,
    "-vn",
    "-acodec", "libmp3lame",
    "-ab", "192k",
    "-f", "mp3",
    "pipe:1"
  ]);

  ff.stdout.pipe(res);

  ff.on("error", () => {
    if (!res.headersSent) res.status(502).send("HLS stream error");
    else res.end();
  });

  req.on("close", () => {
    try { ff.kill("SIGKILL"); } catch (e) {}
  });
}

app.get("/api/stream", async (req, res) => {
  try {
    const rawId = String(req.query.id || "").trim();
    if (!rawId) {
      return res.status(400).send("Missing id");
    }

    if (rawId.startsWith("sc_")) {
      const scId = rawId.slice(3);
      let clientId = await getSoundCloudClientId(false);
      if (clientId) {
        const baseHeaders = {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
        };
        let metaRes = await fetchWithTimeout(
          `https://api-v2.soundcloud.com/tracks/${encodeURIComponent(scId)}?client_id=${encodeURIComponent(clientId)}`,
          { headers: baseHeaders },
          4500
        );
        if (metaRes.status === 401 || metaRes.status === 403) {
          clientId = await getSoundCloudClientId(true);
          metaRes = await fetchWithTimeout(
            `https://api-v2.soundcloud.com/tracks/${encodeURIComponent(scId)}?client_id=${encodeURIComponent(clientId)}`,
            { headers: baseHeaders },
            4500
          );
        }
        if (metaRes.ok) {
          const trackData = await metaRes.json();
          const trackAuth = trackData?.track_authorization || "";
          const transcodings = trackData?.media?.transcodings || [];

          const ordered = [
            ...transcodings.filter((tr) => tr?.url && tr?.format?.protocol === "progressive"),
            ...transcodings.filter((tr) => tr?.url && tr?.format?.protocol === "hls")
          ];

          for (const chosen of ordered) {
            try {
              const sep = chosen.url.includes("?") ? "&" : "?";
              const authParam = trackAuth ? `&track_authorization=${encodeURIComponent(trackAuth)}` : "";
              const streamMetaRes = await fetchWithTimeout(
                `${chosen.url}${sep}client_id=${encodeURIComponent(clientId)}${authParam}`,
                { headers: baseHeaders },
                4500
              );
              if (!streamMetaRes.ok) continue;
              const streamMeta = await streamMetaRes.json();
              if (!streamMeta?.url) continue;

              const isHls = chosen.format?.protocol === "hls" || streamMeta.url.includes(".m3u8");
              if (!isHls) {
                const ok = await pipeUpstreamAudio(streamMeta.url, req, res, {
                  Origin: "https://soundcloud.com",
                  Referer: "https://soundcloud.com/"
                });
                if (ok) return;
              } else {
                streamHlsViaFfmpeg(streamMeta.url, req, res);
                return;
              }
            } catch (e) {}
          }
        }
      }
      return res.status(502).send("SoundCloud stream unavailable");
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
