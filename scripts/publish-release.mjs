/**
 * LubanAI 智盘 - 本地一键发布至 Cloudflare R2 脚本 (零外部依赖, AWS SigV4)
 *
 * 用法:
 *   R2_ACCESS_KEY_ID=xxx R2_SECRET_ACCESS_KEY=yyy node scripts/publish-release.mjs <version>
 *
 * 可选环境变量:
 *   R2_ENDPOINT  默认 https://36871f3f9634e11d4a781950806fb8ce.r2.cloudflarestorage.com
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import https from "node:https";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const DEFAULT_R2_ENDPOINT = "https://36871f3f9634e11d4a781950806fb8ce.r2.cloudflarestorage.com";
const R2_BUCKET = "updates";
const R2_REGION = "auto";
const R2_SERVICE = "s3";
const PUBLIC_MANIFEST_URL = "https://update.186379.xyz/lubanai/version.json";

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key, data) {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function getSigningKey(secretKey, dateStamp, region, service) {
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, "aws4_request");
}

function encodeS3Path(objectKey) {
  return objectKey
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

function putObjectR2({ endpoint, accessKeyId, secretAccessKey, bucket, key, body, contentType, cacheControl }) {
  const endpointUrl = new URL(endpoint);
  const host = endpointUrl.host;
  const basePath = endpointUrl.pathname.replace(/\/+$/, "");
  const canonicalUri = `${basePath}/${encodeURIComponent(bucket)}/${encodeS3Path(key)}`;

  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(body);

  const headerMap = {
    ...(cacheControl ? { "cache-control": cacheControl } : {}),
    "content-length": String(body.length),
    "content-type": contentType,
    host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": amzDate,
  };

  const sortedKeys = Object.keys(headerMap).sort();
  const canonicalHeaders = sortedKeys.map((k) => `${k}:${headerMap[k]}\n`).join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalRequest = [
    "PUT",
    canonicalUri,
    "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${R2_REGION}/${R2_SERVICE}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const signingKey = getSigningKey(secretAccessKey, dateStamp, R2_REGION, R2_SERVICE);
  const signature = crypto
    .createHmac("sha256", signingKey)
    .update(stringToSign, "utf8")
    .digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  const requestHeaders = {
    "Content-Length": body.length,
    "Content-Type": contentType,
    "X-Amz-Content-Sha256": payloadHash,
    "X-Amz-Date": amzDate,
    Authorization: authorization,
    ...(cacheControl ? { "Cache-Control": cacheControl } : {}),
  };

  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        protocol: endpointUrl.protocol,
        hostname: endpointUrl.hostname,
        port: endpointUrl.port || 443,
        path: canonicalUri,
        method: "PUT",
        headers: requestHeaders,
        timeout: 120000,
      },
      (res) => {
        let respBody = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (respBody += chunk));
        res.on("end", () => {
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) {
            resolve();
          } else {
            reject(new Error(`R2 上传失败 (${key}): HTTP ${res.statusCode} ${respBody}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`R2 上传超时 (${key})`)));
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

function fetchJson(urlStr) {
  return new Promise((resolve, reject) => {
    const req = https.get(
      urlStr,
      { headers: { "Cache-Control": "no-cache" }, timeout: 20000 },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => {
          if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
            reject(new Error(`HTTP ${res.statusCode}: ${raw}`));
            return;
          }
          try {
            resolve(JSON.parse(raw));
          } catch (e) {
            reject(new Error(`JSON 解析失败: ${e.message}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("请求超时")));
    req.on("error", reject);
  });
}

async function main() {
  const version = (process.argv[2] || "").trim();
  if (!version) {
    console.error("用法: node scripts/publish-release.mjs <version>");
    process.exit(1);
  }

  const accessKeyId = (process.env.R2_ACCESS_KEY_ID || "").trim();
  const secretAccessKey = (process.env.R2_SECRET_ACCESS_KEY || "").trim();
  const endpoint = (process.env.R2_ENDPOINT || DEFAULT_R2_ENDPOINT).trim().replace(/\/+$/, "");

  if (!accessKeyId || !secretAccessKey) {
    console.error("[publish-release] 缺少环境变量 R2_ACCESS_KEY_ID 或 R2_SECRET_ACCESS_KEY");
    process.exit(1);
  }

  // 1) 调用打包脚本生成补丁包与 version.json
  const packScript = path.join(PROJECT_ROOT, "scripts", "pack-release.mjs");
  console.log(`[publish-release] 正在打包版本 v${version}...`);
  execFileSync(process.execPath, [packScript, version], { stdio: "inherit" });

  const outRoot = path.join(PROJECT_ROOT, "release-out", "lubanai");
  const zipPath = path.join(outRoot, "releases", `lubanai-patch-${version}.zip`);
  const manifestPath = path.join(outRoot, "version.json");

  if (!fs.existsSync(zipPath) || !fs.existsSync(manifestPath)) {
    throw new Error("打包产物缺失，请检查 pack-release.mjs 输出");
  }

  const zipBody = fs.readFileSync(zipPath);
  const manifestBody = fs.readFileSync(manifestPath);

  // 2) 上传补丁包至 R2
  const zipKey = `lubanai/releases/lubanai-patch-${version}.zip`;
  console.log(`[publish-release] 正在上传补丁包 -> ${R2_BUCKET}/${zipKey} (${zipBody.length} bytes)...`);
  await putObjectR2({
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucket: R2_BUCKET,
    key: zipKey,
    body: zipBody,
    contentType: "application/zip",
  });
  console.log("[publish-release] 补丁包上传成功");

  // 3) 上传 version.json 至 R2 (no-cache)
  const manifestKey = "lubanai/version.json";
  console.log(`[publish-release] 正在上传版本清单 -> ${R2_BUCKET}/${manifestKey}...`);
  await putObjectR2({
    endpoint,
    accessKeyId,
    secretAccessKey,
    bucket: R2_BUCKET,
    key: manifestKey,
    body: manifestBody,
    contentType: "application/json",
    cacheControl: "no-cache",
  });
  console.log("[publish-release] 版本清单上传成功");

  // 4) 公网回读校验
  console.log(`[publish-release] 正在校验公网清单: ${PUBLIC_MANIFEST_URL}...`);
  const remoteManifest = await fetchJson(`${PUBLIC_MANIFEST_URL}?t=${Date.now()}`);
  if (String(remoteManifest?.version || "").trim() !== version) {
    throw new Error(
      `公网版本校验不一致: 期望 ${version}, 实际 ${remoteManifest?.version ?? "undefined"}`
    );
  }
  console.log(`[publish-release] 发布与校验完成！当前线上版本: v${remoteManifest.version}`);
}

main().catch((err) => {
  console.error("[publish-release] 发布失败:", err?.message || err);
  process.exit(1);
});
