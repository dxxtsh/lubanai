#!/usr/bin/env node
/**
 * LubanAI 智盘 - 统一媒体产物收口脚本
 *
 * 用法:
 *   node scripts/save-artifact.mjs <local-path-or-http-url> [--name <desired-name>]
 *
 * 功能:
 * - 将本地文件或 HTTP/HTTPS 临时 URL 原子落盘到 config/outputs/
 * - 规范化文件名（仅保留英文/数字/下划线，避免中文与空格）
 * - 若为 .mp4 且检测到本机有 ffprobe/ffmpeg 且编码为 HEVC (H.265)，自动转码为 H.264 (yuv420p) + AAC
 * - 标准输出 JSON: { fileName, relativePath: "outputs/...", absolutePath }
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const ALLOWED_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".mp4", ".webm", ".mov"]);
const MIME_TO_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/gif": ".gif",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "video/quicktime": ".mov",
};

function getOutputsDir() {
  const stateDir = (process.env.OPENCLAW_STATE_DIR || "").trim();
  const base = stateDir ? path.resolve(stateDir) : path.join(PROJECT_ROOT, "config");
  const outDir = path.resolve(path.join(base, "outputs"));
  fs.mkdirSync(outDir, { recursive: true });
  return outDir;
}

function sanitizeBaseName(rawName, fallbackExt) {
  const parsed = path.parse(String(rawName || "").trim());
  let ext = (parsed.ext || fallbackExt || "").toLowerCase();
  if (!ALLOWED_EXTS.has(ext)) {
    ext = fallbackExt && ALLOWED_EXTS.has(fallbackExt.toLowerCase()) ? fallbackExt.toLowerCase() : "";
  }
  let stem = (parsed.name || "")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 48);
  if (!stem) {
    stem = "artifact";
  }
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const rand = crypto.randomBytes(2).toString("hex");
  return `${stem}_${stamp}_${rand}${ext}`;
}

function downloadToFile(urlStr, destPath, redirects = 5) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const client = parsed.protocol === "https:" ? https : http;
    const req = client.get(parsed, { timeout: 120000 }, (res) => {
      if (
        res.statusCode &&
        res.statusCode >= 300 &&
        res.statusCode < 400 &&
        res.headers.location &&
        redirects > 0
      ) {
        res.resume();
        const nextUrl = new URL(res.headers.location, parsed).toString();
        downloadToFile(nextUrl, destPath, redirects - 1).then(resolve, reject);
        return;
      }
      if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
        res.resume();
        reject(new Error(`Download failed: HTTP ${res.statusCode}`));
        return;
      }
      const ctype = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
      const out = fs.createWriteStream(destPath);
      res.pipe(out);
      out.on("finish", () => out.close(() => resolve(MIME_TO_EXT[ctype] || "")));
      out.on("error", (err) => {
        try { fs.rmSync(destPath, { force: true }); } catch {}
        reject(err);
      });
    });
    req.on("timeout", () => req.destroy(new Error("Download timeout")));
    req.on("error", reject);
  });
}

function hasTool(cmd) {
  try {
    execFileSync(cmd, ["-version"], { stdio: "ignore", timeout: 5000 });
    return true;
  } catch {
    return false;
  }
}

function probeVideoCodec(filePath) {
  try {
    const out = execFileSync(
      "ffprobe",
      [
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=codec_name",
        "-of", "default=noprint_wrappers=1:nokey=1",
        filePath,
      ],
      { encoding: "utf8", timeout: 15000 }
    );
    return out.trim().toLowerCase();
  } catch {
    return "";
  }
}

function transcodeHevcToH264(srcPath, destPath) {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-i", srcPath,
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      "-c:a", "aac",
      destPath,
    ],
    { stdio: "pipe", timeout: 600000 }
  );
}

export async function saveArtifact(source, opts = {}) {
  const src = String(source || "").trim();
  if (!src) throw new Error("Missing source path or URL");

  const outputsDir = getOutputsDir();
  const tmpRaw = path.join(outputsDir, `.tmp_${process.pid}_${Date.now()}_${crypto.randomBytes(3).toString("hex")}`);
  let detectedExt = "";
  let rawHintName = opts.name || "";

  try {
    if (/^https?:\/\//i.test(src)) {
      const urlPath = new URL(src).pathname;
      if (!rawHintName) rawHintName = path.basename(urlPath) || "artifact";
      detectedExt = await downloadToFile(src, tmpRaw);
      if (!path.extname(rawHintName) && detectedExt) {
        rawHintName += detectedExt;
      }
    } else {
      const localPath = src.startsWith("file://")
        ? fileURLToPath(src)
        : path.resolve(src);
      if (!fs.existsSync(localPath) || !fs.statSync(localPath).isFile()) {
        throw new Error(`Source file not found: ${localPath}`);
      }
      if (!rawHintName) rawHintName = path.basename(localPath);
      detectedExt = path.extname(localPath).toLowerCase();
      fs.copyFileSync(localPath, tmpRaw);
    }

    const fileName = sanitizeBaseName(rawHintName, detectedExt);
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_EXTS.has(ext)) {
      throw new Error(`Unsupported media extension: ${ext || "(none)"}`);
    }

    const finalPath = path.join(outputsDir, fileName);
    let sourceForRename = tmpRaw;

    if (ext === ".mp4" && hasTool("ffprobe") && hasTool("ffmpeg")) {
      const codec = probeVideoCodec(tmpRaw);
      if (codec === "hevc" || codec === "h265") {
        const tmpTranscoded = `${tmpRaw}.h264.mp4`;
        try {
          transcodeHevcToH264(tmpRaw, tmpTranscoded);
          fs.rmSync(tmpRaw, { force: true });
          sourceForRename = tmpTranscoded;
        } catch (err) {
          try { fs.rmSync(tmpTranscoded, { force: true }); } catch {}
          throw new Error(`HEVC to H.264 transcode failed: ${err?.message || err}`);
        }
      }
    }

    fs.renameSync(sourceForRename, finalPath);
    return {
      fileName,
      relativePath: `outputs/${fileName}`,
      absolutePath: finalPath,
    };
  } catch (err) {
    try { fs.rmSync(tmpRaw, { force: true }); } catch {}
    throw err;
  }
}

async function main() {
  const args = process.argv.slice(2);
  let source = "";
  let name = "";
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--name" && i + 1 < args.length) {
      name = args[++i];
    } else if (!source) {
      source = args[i];
    }
  }
  if (!source) {
    console.error("Usage: node scripts/save-artifact.mjs <local-path-or-url> [--name <name>]");
    process.exit(1);
  }
  const res = await saveArtifact(source, { name });
  process.stdout.write(JSON.stringify(res) + "\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(`[save-artifact] ${err?.message || err}`);
    process.exit(1);
  });
}
