/**
 * build-portable.mjs — 打绿色免安装 Windows 便携包。
 *
 * 产物 moventum-portable-<version>.zip：
 *   node.exe              内置 Node 运行时（win-x64），解压即用不装环境
 *   moventum/             源码（src + examples + package.json + README）
 *   moventum.cmd          CLI 启动器（任意目录可用）
 *   moventum.ps1          PowerShell 启动器
 *   START-HERE.cmd        双击：起 WebUI + 自动开浏览器，数据落包内 data/
 *   README-PORTABLE.txt   三步上手说明
 *
 * 用法：node scripts/build-portable.mjs
 * Node zip 自动从 nodejs.org 下载（缓存到 .cache/），失败时用 --node-zip 指定本地 zip。
 */
import { copyFileSync, createWriteStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PKG = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
const CACHE = join(ROOT, ".cache");
const STAGE = join(ROOT, "dist", "moventum-portable");

// Node 版本：跟 engines 下限对齐的 LTS 线，优先用本机同版本
const localMajor = Number(process.versions.node.split(".")[0]);
const NODE_VERSION = localMajor >= 22 ? process.versions.node : "22.23.4";
const NODE_ZIP_URL = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-win-x64.zip`;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts, shell: false });
  // robocopy: 0-7 都算成功（1=复制了文件），>=8 才是失败
  const ok = cmd === "robocopy" ? r.status !== null && r.status < 8 : r.status === 0;
  if (!ok) throw new Error(`${cmd} ${args.join(" ")} → exit ${r.status}`);
}

async function ensureNodeZip() {
  mkdirSync(CACHE, { recursive: true });
  const cached = join(CACHE, `node-v${NODE_VERSION}-win-x64.zip`);
  // 完整的 win-x64 zip 均大于 25MB；小文件视为上次中断的残骸
  if (existsSync(cached) && statSync(cached).size > 25 * 1024 * 1024) return cached;

  const override = process.argv.find((a) => a.startsWith("--node-zip="));
  if (override) return resolve(override.split("=")[1]);

  if (existsSync(cached)) rmSync(cached, { force: true });
  console.log(`downloading node v${NODE_VERSION} (win-x64)…`);
  const res = await fetch(NODE_ZIP_URL, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} — 手动下载后用 --node-zip=<path> 重跑`);
  const expected = Number(res.headers.get("content-length") || 0);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(cached));
  const got = statSync(cached).size;
  if (expected && got !== expected) throw new Error(`truncated: got ${got}/${expected} bytes — rerun to retry`);
  if (got < 25 * 1024 * 1024) throw new Error("downloaded zip looks truncated — rerun to retry");
  console.log(`cached → ${cached} (${Math.round(got / 1024 / 1024)}MB)`);
  return cached;
}

function main() {
  // ── 干净 stage ──
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(STAGE, { recursive: true });

  // ── 源码 ──
  const app = join(STAGE, "moventum");
  mkdirSync(app, { recursive: true });
  for (const entry of ["src", "examples"]) {
    sh("robocopy", [join(ROOT, entry), join(app, entry), "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"]);
  }
  for (const entry of ["package.json", "README.md", "LICENSE"]) {
    if (existsSync(join(ROOT, entry))) copyFileSync(join(ROOT, entry), join(app, entry));
  }
  // robocopy 对"成功"返回 1，统一放行（上面 sh 只拦 >=2 会漏，这里补一道存在性检查）
  if (!existsSync(join(app, "src", "cli", "cli.ts"))) throw new Error("robocopy failed to stage src/");

  // ── 启动器 ──
  writeFileSync(
    join(STAGE, "moventum.cmd"),
    [
      "@echo off",
      'rem moventum CLI — 数据落本包 data/ 目录',
      'if not defined MOVENTUM_DATA_DIR set "MOVENTUM_DATA_DIR=%~dp0data"',
      '"%~dp0node.exe" "%~dp0moventum\\src\\cli\\cli.ts" %*',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );

  writeFileSync(
    join(STAGE, "moventum.ps1"),
    [
      "# moventum CLI — 数据落本包 data/ 目录",
      '$env:MOVENTUM_DATA_DIR = Join-Path $PSScriptRoot "data"',
      '& (Join-Path $PSScriptRoot "node.exe") (Join-Path $PSScriptRoot "moventum\\src\\cli\\cli.ts") @args',
      "exit $LASTEXITCODE",
      "",
    ].join("\r\n"),
  );

  writeFileSync(
    join(STAGE, "START-HERE.cmd"),
    [
      "@echo off",
      "title moventum webui",
      'set "MOVENTUM_DATA_DIR=%~dp0data"',
      'start "moventum webui" /min cmd /c "\"%~dp0node.exe\" \"%~dp0moventum\\src\\cli\\cli.ts\" serve"',
      "%WINDIR%\\System32\\timeout.exe /t 2 /nobreak >nul",
      "start \"\" http://127.0.0.1:7788",
      "echo moventum webui is running (minimized window). Close that window to stop.",
      "echo CLI: open a terminal here and run moventum.cmd",
      "pause >nul",
      "",
    ].join("\r\n"),
  );

  writeFileSync(
    join(STAGE, "README-PORTABLE.txt"),
    [
      `moventum ${PKG.version} — portable (Windows x64)`,
      "",
      "1. Double-click START-HERE.cmd  → webui opens at http://127.0.0.1:7788",
      "   (a minimized console window IS the server; closing it stops moventum)",
      "2. CLI: open a terminal in this folder, run:",
      "      moventum.cmd run moventum\\examples\\release-with-approval.workflow.json",
      "      moventum.cmd list",
      "      moventum.cmd approve <instanceId> allow",
      "3. All data lives in the data\\ folder next to this file.",
      "   Delete the folder = uninstall. No registry, no services, nothing outside.",
      "",
      "Requires nothing preinstalled. Docs: moventum\\README.md",
      "",
    ].join("\r\n"),
  );

  console.log("stage ready:", STAGE);
}

main();

// run() 主流程放这里：async 下载 + 打包
async function run() {
  const zipPath = await ensureNodeZip();
  // 系统 bsdtar（C:\Windows\System32\tar.exe）原生支持 zip 读/写；
  // Git Bash 的 GNU tar 不行（无 zip 支持 + 把 C:\ 当 ssh 主机）
  const BSDTAR = "C:\\Windows\\System32\\tar.exe";

  // 解 node.exe：整包解到临时目录
  const tmp = join(CACHE, "node-extract");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  sh(BSDTAR, ["-xf", zipPath, "-C", tmp]);
  const inner = join(tmp, `node-v${NODE_VERSION}-win-x64`);
  const exe = join(STAGE, "node.exe");
  rmSync(exe, { force: true });
  copyFileSync(join(inner, "node.exe"), exe);

  // ── zip 打包 ──
  const outZip = join(ROOT, "dist", `moventum-portable-${PKG.version}.zip`);
  rmSync(outZip, { force: true });
  sh(BSDTAR, ["-a", "-c", "-f", outZip, "-C", join(ROOT, "dist"), "moventum-portable"]);
  console.log("DONE →", outZip);
}

run().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
