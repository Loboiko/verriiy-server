import express from "express";
import cors from "cors";
import { spawn } from "child_process";
import fs from "fs";

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());

// Определяем путь к yt-dlp: сначала явно заданный YTDLP_BIN, затем локальный ./yt-dlp, иначе системный yt-dlp
function getYtDlpBin() {
  if (process.env.YTDLP_BIN) {
    return process.env.YTDLP_BIN;
  }
  if (fs.existsSync("./yt-dlp")) {
    return "./yt-dlp";
  }
  return "yt-dlp";
}

// Вспомогательная функция запуска yt-dlp с таймаутом и обработкой ошибок процесса
function runYtDlp(args, timeoutMs = 18000) {
  return new Promise((resolve, reject) => {
    const bin = getYtDlpBin();
    const proc = spawn(bin, args);
    let stdout = "";
    let stderr = "";
    let settled = false;

    const finish = (err, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        reject(err);
      } else {
        resolve(data);
      }
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch (e) {}
      finish(new Error("yt-dlp timeout"));
    }, timeoutMs);

    proc.on("error", (err) => {
      finish(new Error(`Failed to start ${bin}: ${err.message}`));
    });

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });

    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });

    proc.on("close", (code) => {
      if (code === 0) {
        finish(null, stdout);
      } else {
        finish(new Error(stderr.trim() || `yt-dlp exited with code ${code}`));
      }
    });
  });
}

// Поиск полных треков: GET /api/search?q=...&mode=...
app.get("/api/search", async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const mode = String(req.query.mode || "all").trim();
    if (!q) {
      return res.json({ tracks: [] });
    }

    const searchQuery = mode === "lyrics" ? `${q} lyrics song` : q;
    const raw = await runYtDlp(
      [
        `ytsearch20:${searchQuery}`,
        "--dump-json",
        "--no-warnings",
        "--skip-download",
        "--flat-playlist"
      ],
      18000
    );

    const tracks = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const info = JSON.parse(trimmed);
        const dur = Number(info.duration || 0);
        if (!info.id || !info.title || (dur > 0 && dur < 30)) continue;

        const cleanTitle = String(info.title)
          .replace(/\s*\((official\s*(video|audio)|lyric\s*video)\)\s*/gi, "")
          .trim();
        const artist = String(info.uploader || info.channel || "Исполнитель")
          .replace(/\s*-\s*Topic$/i, "")
          .trim();
        const thumb = Array.isArray(info.thumbnails) && info.thumbnails.length
          ? info.thumbnails[info.thumbnails.length - 1].url
          : (info.thumbnail || "");

        tracks.push({
          id: "yt_" + info.id,
          title: cleanTitle || info.title,
          artist,
          duration: Math.round(dur || 180),
          artwork: thumb,
          streamUrl: `/api/stream?id=yt_${encodeURIComponent(info.id)}`
        });
      } catch (e) {}
    }

    res.json({ tracks: tracks.slice(0, 25) });
  } catch (err) {
    res.status(500).json({ tracks: [], error: err.message });
  }
});

// Стриминг аудиопотока: GET /api/stream?id=...
app.get("/api/stream", (req, res) => {
  try {
    const rawId = String(req.query.id || "").trim();
    if (!rawId) {
      return res.status(400).send("Missing id");
    }

    const videoId = rawId.startsWith("yt_") ? rawId.slice(3) : rawId;
    const watchUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;

    res.setHeader("Content-Type", "audio/mpeg");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Accept-Ranges", "bytes");

    const ytProc = spawn(getYtDlpBin(), [
      watchUrl,
      "-f", "bestaudio[ext=m4a]/bestaudio/best",
      "-o", "-",
      "--no-warnings",
      "--quiet"
    ]);

    ytProc.stdout.pipe(res);

    ytProc.stderr.on("data", () => {});

    ytProc.on("error", () => {
      if (!res.headersSent) {
        res.status(502).send("Stream error");
      } else {
        res.end();
      }
    });

    req.on("close", () => {
      try {
        ytProc.kill("SIGKILL");
      } catch (e) {}
    });
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).send("Stream initialization error");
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
