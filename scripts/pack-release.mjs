/**
 * LubanAI 智盘 - 本地补丁发版打包脚本
 *
 * 用法: node scripts/pack-release.mjs <version>
 * 示例: node scripts/pack-release.mjs 1.0.1
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

const R2_BASE_URL = "https://update.186379.xyz/lubanai";

function readPackageVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_ROOT, "package.json"), "utf8"));
    return pkg?.version ? String(pkg.version).trim() : "";
  } catch {
    return "";
  }
}

function copyDirRecursiveSync(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursiveSync(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function createZip(stagingDir, zipPath) {
  fs.mkdirSync(path.dirname(zipPath), { recursive: true });
  if (fs.existsSync(zipPath)) fs.rmSync(zipPath, { force: true });

  if (process.platform === "win32") {
    const safeSrc = path.join(stagingDir, "*").replace(/'/g, "''");
    const safeZip = zipPath.replace(/'/g, "''");
    execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `Compress-Archive -Path '${safeSrc}' -DestinationPath '${safeZip}' -Force`,
      ],
      { stdio: "inherit" }
    );
  } else {
    execFileSync("zip", ["-rq", zipPath, "."], { cwd: stagingDir, stdio: "inherit" });
  }
}

function computeSha256(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

function main() {
  const argVersion = (process.argv[2] || "").trim();
  const version = argVersion || readPackageVersion();
  if (!version) {
    console.error("用法: node scripts/pack-release.mjs <version>");
    process.exit(1);
  }

  const outRoot = path.join(PROJECT_ROOT, "release-out", "lubanai");
  const releasesDir = path.join(outRoot, "releases");
  const zipName = `lubanai-patch-${version}.zip`;
  const zipPath = path.join(releasesDir, zipName);
  const manifestPath = path.join(outRoot, "version.json");

  const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "lubanai-release-"));
  try {
    // 仅打包白名单产物: dist/、resources/、scripts/patch-openclaw.js、scripts/save-artifact.mjs
    for (const dirName of ["dist", "resources"]) {
      const srcDir = path.join(PROJECT_ROOT, dirName);
      if (!fs.existsSync(srcDir)) {
        throw new Error(`缺少必需目录: ${dirName}/ (请先执行 npm run build)`);
      }
      copyDirRecursiveSync(srcDir, path.join(stagingDir, dirName));
    }

    const scriptsDest = path.join(stagingDir, "scripts");
    fs.mkdirSync(scriptsDest, { recursive: true });
    for (const scriptName of ["patch-openclaw.js", "save-artifact.mjs"]) {
      const scriptSrc = path.join(PROJECT_ROOT, "scripts", scriptName);
      if (!fs.existsSync(scriptSrc)) {
        throw new Error(`缺少必需文件: scripts/${scriptName}`);
      }
      fs.copyFileSync(scriptSrc, path.join(scriptsDest, scriptName));
    }

    const updatedAt = new Date().toISOString();
    fs.writeFileSync(
      path.join(stagingDir, "resources", "version.json"),
      JSON.stringify({ version, updatedAt }, null, 2) + "\n",
      "utf8"
    );

    createZip(stagingDir, zipPath);

    const sha256 = computeSha256(zipPath);
    const size = fs.statSync(zipPath).size;
    const manifest = {
      version,
      url: `${R2_BASE_URL}/releases/${zipName}`,
      sha256,
      size,
      updatedAt,
    };

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
    console.log(`[pack-release] 补丁包已生成: ${zipPath} (${size} bytes)`);
    console.log(`[pack-release] SHA256: ${sha256}`);
    console.log(`[pack-release] 清单已生成: ${manifestPath}`);
  } finally {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  }
}

main();
