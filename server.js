
import express from "express";
import { Ytdl } from "@distube/ytdl-core";
import { pipeline } from "node:stream/promises";
import { createWriteStream, createReadStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ffmpegPath from "ffmpeg-static";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const yt = new Ytdl({ lang: "en", country: "US" });

const PORT = process.env.PORT || 3000;
const infoCache = new Map();
const CACHE_TTL = 10 * 60 * 1000;

app.use(express.json({ limit: "20kb" }));
app.use(express.static(path.join(__dirname, "public")));

// --------------------------------------------------
// HELPERS
// --------------------------------------------------

function cleanText(value = "", max = 160) {
  return String(value)
    .replace(/[\r\n\0]/g, " ")
    .slice(0, max);
}

function parseYouTubeUrl(value) {
  if (typeof value !== "string" || value.length > 500) {
    throw new Error("Enter a valid YouTube URL.");
  }

  let url;

  try {
    url = new URL(value);
  } catch {
    throw new Error("Enter a valid YouTube URL.");
  }

  const host = url.hostname
    .toLowerCase()
    .replace(/^www\./, "");

  if (![
    "youtube.com",
    "m.youtube.com",
    "music.youtube.com",
    "youtu.be"
  ].includes(host)) {
    throw new Error("Only YouTube video links are supported.");
  }

  return url.toString();
}

function cacheInfo(id, info) {
  infoCache.set(id, {
    info,
    expires: Date.now() + CACHE_TTL
  });

  if (infoCache.size > 100) {
    const oldest = infoCache.keys().next().value;
    infoCache.delete(oldest);
  }
}

function getCachedInfo(id) {
  const entry = infoCache.get(id);

  if (!entry || entry.expires < Date.now()) {
    infoCache.delete(id);
    return null;
  }

  return entry.info;
}

function videoSummary(video) {
  return {
    id: video.id,
    url: video.url ||
      `https://www.youtube.com/watch?v=${video.id}`,
    title: video.title || "Untitled video",
    author: video.author?.name || "Unknown channel",
    duration: Number(video.lengthSeconds || 0),
    views: Number(video.viewCount || 0),
    thumbnail:
      video.thumbnails?.at(-1)?.url ||
      `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`,
    isLive: Boolean(video.isLive)
  };
}

function formatSummary(format) {
  const size = Number(format.contentLength || 0);

  const label = format.hasVideo
    ? `${format.qualityLabel || (format.height ? format.height + "p" : "Video")}${
        format.fps && format.fps > 30
          ? ` ${format.fps}fps`
          : ""
      }`
    : `Audio${
        format.audioBitrate
          ? ` ${format.audioBitrate}kbps`
          : ""
      }`;

  return {
    itag: Number(format.itag),
    label,
    container: format.container || "unknown",
    hasAudio: Boolean(format.hasAudio),
    hasVideo: Boolean(format.hasVideo),
    size,
    sizeLabel: size
      ? `${(size / 1024 / 1024).toFixed(1)} MB`
      : "Size varies",
    mimeType: format.mimeType || "",
    isDrm: Boolean(format.isDrm),
    isOtf: Boolean(format.isOtf)
  };
}

// --------------------------------------------------
// FFMPEG
// --------------------------------------------------

function runFFmpeg(args) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) {
      return reject(
        new Error("FFmpeg binary was not found. Reinstall ffmpeg-static.")
      );
    }

    console.log("Starting FFmpeg...");

    const process = spawn(ffmpegPath, args, {
      stdio: ["ignore", "ignore", "pipe"]
    });

    let stderr = "";

    process.stderr.on("data", data => {
      stderr += data.toString();
    });

    process.on("error", error => {
      reject(error);
    });

    process.on("close", code => {
      if (code === 0) {
        console.log("FFmpeg completed successfully.");
        resolve();
      } else {
        console.error("FFmpeg error:", stderr);

        reject(
          new Error(
            `FFmpeg failed with code ${code}: ${stderr.slice(-1500)}`
          )
        );
      }
    });
  });
}

// --------------------------------------------------
// SEARCH
// --------------------------------------------------

app.get("/api/search", async (req, res) => {
  try {
    const q = cleanText(req.query.q, 120).trim();

    if (q.length < 2) {
      return res.status(400).json({
        error: "Enter at least 2 characters."
      });
    }

    const results = await yt.search(q, {
      limit: 15,
      safeSearch: true
    });

    res.json({
      results: results.map(videoSummary)
    });

  } catch (error) {
    console.error("Search error:", error.message);

    res.status(502).json({
      error: cleanText(error.message || "Search failed.", 220)
    });
  }
});

// --------------------------------------------------
// VIDEO INFORMATION AND FORMATS
// --------------------------------------------------

app.get("/api/info", async (req, res) => {
  try {
    const url = parseYouTubeUrl(req.query.url);

    const info = await yt.getInfo(url);

    const id = info.videoDetails.id;

    cacheInfo(id, info);

    const details = info.videoDetails;

    console.log(
      "Available formats:",
      info.formats.map(f => ({
        itag: f.itag,
        container: f.container,
        hasVideo: f.hasVideo,
        hasAudio: f.hasAudio,
        videoCodec: f.videoCodec,
        audioCodec: f.audioCodec,
        mimeType: f.mimeType
      }))
    );

    // Only show video formats in the quality selector.
    const videoFormats = [
      ...new Map(
        info.formats
          .filter(f =>
            !f.isDrm &&
            !f.isOtf &&
            f.hasVideo
          )
          .map(f => [f.itag, formatSummary(f)])
      ).values()
    ];

    res.json({
      video: {
        id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: details.title,
        author: details.author?.name || "Unknown channel",
        duration: Number(details.lengthSeconds || 0),
        views: Number(details.viewCount || 0),
        description: cleanText(
          details.description || "",
          1000
        ),
        thumbnail:
          details.thumbnails?.at(-1)?.url ||
          `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
      },

      formats: videoFormats
    });

  } catch (error) {
    console.error("Video info error:", error.message);

    res.status(502).json({
      error: cleanText(
        error.message || "Could not load video information.",
        220
      )
    });
  }
});

// --------------------------------------------------
// RELATED VIDEOS
// --------------------------------------------------

app.get("/api/related/:id", async (req, res) => {
  try {
    const id = cleanText(req.params.id, 20);

    if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
      return res.status(400).json({
        error: "Invalid video ID."
      });
    }

    const related = await yt.getRelated(id, {
      limit: 12
    });

    res.json({
      results: related.map(videoSummary)
    });

  } catch (error) {
    console.error("Related videos error:", error.message);

    res.status(502).json({
      error: cleanText(
        error.message || "Could not load related videos.",
        220
      )
    });
  }
});

// --------------------------------------------------
// DOWNLOAD VIDEO + AUDIO WITH FFMPEG
// --------------------------------------------------

app.get("/api/download", async (req, res) => {
  let tempDir;

  try {
    const id = String(req.query.id || "").trim();
    const itagValue = String(req.query.itag || "").trim();
    const itag = Number(itagValue);

    console.log("Download request:", {
      id,
      itagValue,
      itag
    });

    if (
      !/^[a-zA-Z0-9_-]{11}$/.test(id) ||
      !/^\d+$/.test(itagValue)
    ) {
      return res.status(400).json({
        error: "Invalid video ID or quality selection."
      });
    }

    // Get video information.
    let info = getCachedInfo(id);

    if (!info) {
      info = await yt.getInfo(
        `https://www.youtube.com/watch?v=${id}`
      );

      cacheInfo(id, info);
    }

    // Find selected video format.
    const videoFormat = info.formats.find(f =>
      Number(f.itag) === itag &&
      f.hasVideo &&
      !f.isDrm &&
      !f.isOtf
    );

    if (!videoFormat) {
      return res.status(404).json({
        error: "Selected video quality is unavailable."
      });
    }

    const isMp4 = videoFormat.container === "mp4";
    const outputExt = isMp4 ? "mp4" : "webm";

    // Find a compatible audio format.
    let audioFormat = null;

    if (!videoFormat.hasAudio) {
      const audioFormats = info.formats.filter(f =>
        f.hasAudio &&
        !f.hasVideo &&
        !f.isDrm &&
        !f.isOtf
      );

      if (isMp4) {
        audioFormat = audioFormats.find(f =>
          f.container === "mp4" &&
          f.audioCodec?.startsWith("mp4a")
        );
      } else {
        audioFormat = audioFormats.find(f =>
          f.container === "webm" &&
          f.audioCodec === "opus"
        );
      }

      if (!audioFormat) {
        return res.status(404).json({
          error: "No compatible audio stream was found."
        });
      }
    }

    console.log("Selected video:", {
      itag: videoFormat.itag,
      container: videoFormat.container,
      videoCodec: videoFormat.videoCodec,
      hasAudio: videoFormat.hasAudio
    });

    console.log("Selected audio:", audioFormat
      ? {
          itag: audioFormat.itag,
          container: audioFormat.container,
          audioCodec: audioFormat.audioCodec
        }
      : "Video already contains audio"
    );

    // Prepare filename.
    const title = cleanText(
      info.videoDetails.title || "youtube-video",
      100
    )
      .replace(/[<>:"/\\|?*]/g, "_")
      .trim() || "youtube-video";

    const filename = `${title}.${outputExt}`;

    // Direct download if format already has audio.
    if (videoFormat.hasAudio) {
      res.setHeader(
        "Content-Type",
        videoFormat.mimeType?.split(";")[0] ||
          "application/octet-stream"
      );

      res.setHeader(
        "Content-Disposition",
        `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
      );

      const stream = yt.download(info, {
        format: videoFormat
      });

      stream.on("error", error => {
        console.error("Direct download error:", error.message);

        if (!res.destroyed) {
          res.destroy(error);
        }
      });

      return await pipeline(stream, res);
    }

    // Create temporary working directory.
    tempDir = await mkdtemp(
      path.join(tmpdir(), "clipnest-")
    );

    const videoPath = path.join(
      tempDir,
      `video.${videoFormat.container}`
    );

    const audioPath = path.join(
      tempDir,
      `audio.${audioFormat.container}`
    );

    const outputPath = path.join(
      tempDir,
      filename
    );

    console.log("Downloading video and audio streams...");

    // Download both streams simultaneously.
    await Promise.all([
      pipeline(
        yt.download(info, {
          format: videoFormat
        }),
        createWriteStream(videoPath)
      ),

      pipeline(
        yt.download(info, {
          format: audioFormat
        }),
        createWriteStream(audioPath)
      )
    ]);

    console.log("Both streams downloaded.");
    console.log("Starting FFmpeg merge...");

    // FFmpeg merge without video re-encoding.
    const ffmpegArgs = [
      "-y",

      "-i", videoPath,
      "-i", audioPath,

      "-map", "0:v:0",
      "-map", "1:a:0",

      "-c:v", "copy",
      "-c:a", "copy"
    ];

    if (isMp4) {
      ffmpegArgs.push(
        "-movflags", "+faststart",
        "-f", "mp4"
      );
    } else {
      ffmpegArgs.push(
        "-f", "webm"
      );
    }

    ffmpegArgs.push(outputPath);

    await runFFmpeg(ffmpegArgs);

    console.log("Merge completed:", filename);

    // Send final merged video.
    res.setHeader(
      "Content-Type",
      isMp4 ? "video/mp4" : "video/webm"
    );

    res.setHeader(
      "Content-Disposition",
      `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`
    );

    await pipeline(
      createReadStream(outputPath),
      res
    );

    console.log("Download completed:", filename);

  } catch (error) {
    console.error("Download error:", error.message);

    if (!res.headersSent && !res.destroyed) {
      res.status(502).json({
        error: cleanText(
          error.message || "Download or merging failed.",
          500
        )
      });
    } else if (!res.destroyed) {
      res.destroy(error);
    }

  } finally {
    // Always remove temporary files.
    if (tempDir) {
      await rm(tempDir, {
        recursive: true,
        force: true
      }).catch(error => {
        console.error(
          "Temporary file cleanup error:",
          error.message
        );
      });
    }
  }
});

// --------------------------------------------------
// HEALTH CHECK
// --------------------------------------------------

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    ffmpeg: Boolean(ffmpegPath)
  });
});

// --------------------------------------------------
// START SERVER
// --------------------------------------------------

app.listen(PORT, () => {
  console.log(
    `YouTube Downloader running at http://localhost:${PORT}`
  );

  console.log(
    `FFmpeg available: ${Boolean(ffmpegPath)}`
  );
});


// import express from "express";
// import { Ytdl } from "@distube/ytdl-core";
// import { pipeline } from "node:stream/promises";
// import path from "node:path";
// import { fileURLToPath } from "node:url";
// import { spawn } from "node:child_process";
// import { createWriteStream, createReadStream } from "node:fs";
// import { mkdtemp, rm } from "node:fs/promises";
// import { tmpdir } from "node:os";
// import ffmpegPath from "ffmpeg-static";

// const __dirname = path.dirname(fileURLToPath(import.meta.url));
// const app = express();
// const yt = new Ytdl({ lang: "en", country: "US" });
// const PORT = process.env.PORT || 3000;
// const infoCache = new Map();
// const CACHE_TTL = 10 * 60 * 1000;

// app.use(express.json({ limit: "20kb" }));
// app.use(express.static(path.join(__dirname, "public")));

// function cleanText(value = "", max = 160) {
//   return String(value).replace(/[\r\n\0]/g, " ").slice(0, max);
// }

// function parseYouTubeUrl(value) {
//   if (typeof value !== "string" || value.length > 500) {
//     throw new Error("Enter a valid YouTube URL.");
//   }
//   let url;
//   try { url = new URL(value); } catch { throw new Error("Enter a valid YouTube URL."); }
//   const host = url.hostname.toLowerCase().replace(/^www\./, "");
//   if (!["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host)) {
//     throw new Error("Only YouTube video links are supported.");
//   }
//   return url.toString();
// }

// function cacheInfo(id, info) {
//   infoCache.set(id, { info, expires: Date.now() + CACHE_TTL });
//   if (infoCache.size > 100) {
//     const oldest = infoCache.keys().next().value;
//     infoCache.delete(oldest);
//   }
// }

// function getCachedInfo(id) {
//   const entry = infoCache.get(id);
//   if (!entry || entry.expires < Date.now()) {
//     infoCache.delete(id);
//     return null;
//   }
//   return entry.info;
// }

// function videoSummary(video) {
//   return {
//     id: video.id,
//     url: video.url || `https://www.youtube.com/watch?v=${video.id}`,
//     title: video.title || "Untitled video",
//     author: video.author?.name || "Unknown channel",
//     duration: Number(video.lengthSeconds || 0),
//     views: Number(video.viewCount || 0),
//     thumbnail: video.thumbnails?.at(-1)?.url || `https://i.ytimg.com/vi/${video.id}/hqdefault.jpg`,
//     isLive: Boolean(video.isLive)
//   };
// }

// function formatSummary(format) {
//   const size = Number(format.contentLength || 0);
//   const label = format.hasVideo
//     ? `${format.qualityLabel || format.height + "p" || "Video"}${format.fps && format.fps > 30 ? ` ${format.fps}fps` : ""}`
//     : `Audio${format.audioBitrate ? ` ${format.audioBitrate}kbps` : ""}`;
//   return {
//     itag: Number(format.itag),
//     label,
//     container: format.container || "unknown",
//     hasAudio: Boolean(format.hasAudio),
//     hasVideo: Boolean(format.hasVideo),
//     size,
//     sizeLabel: size ? `${(size / 1024 / 1024).toFixed(1)} MB` : "Size varies",
//     mimeType: format.mimeType || "",
//     isDrm: Boolean(format.isDrm),
//     isOtf: Boolean(format.isOtf)
//   };
// }

// app.get("/api/search", async (req, res) => {
//   try {
//     const q = cleanText(req.query.q, 120).trim();
//     if (q.length < 2) return res.status(400).json({ error: "Enter at least 2 characters." });
//     const results = await yt.search(q, { limit: 15, safeSearch: true });
//     res.json({ results: results.map(videoSummary) });
//   } catch (error) {
//     res.status(502).json({ error: cleanText(error.message || "Search failed.", 220) });
//   }
// });

// app.get("/api/info", async (req, res) => {
//   try {
//     const url = parseYouTubeUrl(req.query.url);
//     const info = await yt.getInfo(url);    
//     const id = info.videoDetails.id;
//     cacheInfo(id, info);
//     const details = info.videoDetails;
//     console.log(
//   "Available formats:",
//   info.formats.map(f => ({
//     itag: f.itag,
//     container: f.container,
//     hasVideo: f.hasVideo,
//     hasAudio: f.hasAudio,
//     videoCodec: f.videoCodec,
//     audioCodec: f.audioCodec,
//     mimeType: f.mimeType
//   }))
// );
//     res.json({
//       video: {
//         id,
//         url: `https://www.youtube.com/watch?v=${id}`,
//         title: details.title,
//         author: details.author?.name || "Unknown channel",
//         duration: Number(details.lengthSeconds || 0),
//         views: Number(details.viewCount || 0),
//         description: cleanText(details.description || "", 1000),
//         thumbnail: details.thumbnails?.at(-1)?.url || `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
//       },
//       formats: [
//         ...new Map(
//           info.formats
//             .filter(f => !f.isDrm && !f.isOtf && (f.hasVideo || f.hasAudio))
//             .map(f => [f.itag, formatSummary(f)])
//         ).values()
//       ]
//     });
//   } catch (error) {
//     res.status(502).json({ error: cleanText(error.message || "Could not load video information.", 220) });
//   }
// });

// app.get("/api/related/:id", async (req, res) => {
//   try {
//     const id = cleanText(req.params.id, 20);
//     if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return res.status(400).json({ error: "Invalid video ID." });
//     const related = await yt.getRelated(id, { limit: 12 });
//     res.json({ results: related.map(videoSummary) });
//   } catch (error) {
//     res.status(502).json({ error: cleanText(error.message || "Could not load related videos.", 220) });
//   }
// });

// app.get("/api/download", async (req, res) => {
//   let stream;
//   try {
//     const id = String(req.query.id || "").trim();
//     const itagValue = String(req.query.itag || "").trim();
//     const itag = Number(itagValue);

//     console.log("Download request:", { id, itagValue, itag });

//     if (!/^[a-zA-Z0-9_-]{11}$/.test(id) || !/^\d+$/.test(itagValue)) {
//       return res.status(400).json({
//         error: "Invalid video ID or quality selection.",
//         received: { id, itagValue }
//       });
//     }

//     let info = getCachedInfo(id);
//     if (!info) {
//       info = await yt.getInfo(`https://www.youtube.com/watch?v=${id}`);
//       cacheInfo(id, info);
//     }

//     const format = info.formats.find(f =>
//       Number(f.itag) === itag && !f.isDrm && !f.isOtf && (f.hasVideo || f.hasAudio)
//     );
//     if (!format) return res.status(404).json({ error: "That format is no longer available. Reload the video and try again." });

//     const title = cleanText(info.videoDetails.title || "youtube-video", 100)
//       .replace(/[<>:"\/\\|?*]/g, "_").trim() || "youtube-video";
//     const ext = format.container || "bin";
//     const filename = `${title}.${ext}`;
//     res.setHeader("Content-Type", format.mimeType?.split(";")[0] || "application/octet-stream");
//     res.setHeader("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`);
//     if (format.contentLength) res.setHeader("Content-Length", String(format.contentLength));

//     stream = yt.download(info, { format });
//     stream.on("error", error => {
//       console.error("Download stream error:", error.message);
//       if (!res.headersSent) res.status(502).json({ error: "The download stream failed. Please try another quality." });
//       else res.destroy(error);
//     });
//     await pipeline(stream, res);
//   } catch (error) {
//     console.error("Download error:", error.message);
//     if (!res.headersSent) res.status(502).json({ error: cleanText(error.message || "Download failed.", 220) });
//     else res.destroy(error);
//   }
// });

// app.get("/api/health", (_req, res) => res.json({ ok: true }));

// app.listen(PORT, () => {
//   console.log(`YouTube Downloader running at http://localhost:${PORT}`);
// });
