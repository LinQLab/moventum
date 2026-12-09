/**
 * build-portable.mjs — build the green, install-free Windows portable package.
 *
 * Artifact moventum-portable-<version>.zip:
 *   node.exe              bundled Node runtime (win-x64), unzip and run — no environment setup
 *   moventum/             source (src + examples + package.json + README)
 *   moventum.cmd          CLI launcher (usable from any directory)
 *   moventum.ps1          PowerShell launcher
 *   START-HERE.cmd        double-click: starts the WebUI + opens a browser automatically, data lands in the package's data/
 *   README-PORTABLE.txt   three-step getting-started note
 *
 * Usage: node scripts/build-portable.mjs
 * The Node zip is downloaded automatically from nodejs.org (cached in .cache/); on failure pass a local zip via --node-zip.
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

// Node version: the LTS line matching the engines floor; prefer the locally installed same version
const localMajor = Number(process.versions.node.split(".")[0]);
const NODE_VERSION = localMajor >= 22 ? process.versions.node : "22.23.4";
const NODE_ZIP_URL = `https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-win-x64.zip`;

function sh(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { stdio: "inherit", ...opts, shell: false });
  // robocopy: 0-7 all count as success (1 = files copied); >= 8 is failure
  const ok = cmd === "robocopy" ? r.status !== null && r.status < 8 : r.status === 0;
  if (!ok) throw new Error(`${cmd} ${args.join(" ")} → exit ${r.status}`);
}

async function ensureNodeZip() {
  mkdirSync(CACHE, { recursive: true });
  const cached = join(CACHE, `node-v${NODE_VERSION}-win-x64.zip`);
  // a complete win-x64 zip is always > 25MB; smaller files are treated as debris from an interrupted download
  if (existsSync(cached) && statSync(cached).size > 25 * 1024 * 1024) return cached;

  const override = process.argv.find((a) => a.startsWith("--node-zip="));
  if (override) return resolve(override.split("=")[1]);

  if (existsSync(cached)) rmSync(cached, { force: true });
  console.log(`downloading node v${NODE_VERSION} (win-x64)…`);
  const res = await fetch(NODE_ZIP_URL, { redirect: "follow" });
  if (!res.ok) throw new Error(`download failed: HTTP ${res.status} — download it manually and rerun with --node-zip=<path>`);
  const expected = Number(res.headers.get("content-length") || 0);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(cached));
  const got = statSync(cached).size;
  if (expected && got !== expected) throw new Error(`truncated: got ${got}/${expected} bytes — rerun to retry`);
  if (got < 25 * 1024 * 1024) throw new Error("downloaded zip looks truncated — rerun to retry");
  console.log(`cached → ${cached} (${Math.round(got / 1024 / 1024)}MB)`);
  return cached;
}

function main() {
  // ── Clean stage ──────────────────────────────────────────
  rmSync(STAGE, { recursive: true, force: true });
  mkdirSync(STAGE, { recursive: true });

  // ── Source ───────────────────────────────────────────────
  const app = join(STAGE, "moventum");
  mkdirSync(app, { recursive: true });
  for (const entry of ["src", "examples", "templates", "assets"]) {
    if (existsSync(join(ROOT, entry))) sh("robocopy", [join(ROOT, entry), join(app, entry), "/E", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"]);
  }
  for (const entry of ["package.json", "README.md", "LICENSE"]) {
    if (existsSync(join(ROOT, entry))) copyFileSync(join(ROOT, entry), join(app, entry));
  }
  // robocopy returns 1 for "success"; let it through (the sh wrapper above only rejects >= 2 and would miss it — this adds an existence check)
  if (!existsSync(join(app, "src", "cli", "cli.ts"))) throw new Error("robocopy failed to stage src/");

  // ── Launchers ────────────────────────────────────────────
  writeFileSync(
    join(STAGE, "moventum.cmd"),
    [
      "@echo off",
      'rem moventum CLI — data lives in the bundled data/ directory',
      'if not defined MOVENTUM_DATA_DIR set "MOVENTUM_DATA_DIR=%~dp0data"',
      '"%~dp0node.exe" "%~dp0moventum\\src\\cli\\cli.ts" %*',
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n"),
  );

  writeFileSync(
    join(STAGE, "moventum.ps1"),
    [
      "# moventum CLI — data lives in the bundled data/ directory",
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

// run() main flow lives here: async download + packaging
async function run() {
  const zipPath = await ensureNodeZip();
  // System bsdtar (C:\Windows\System32\tar.exe) natively supports reading/writing zip;
  // Git Bash GNU tar does not (no zip support + treats C:\ as an ssh host)
  const BSDTAR = "C:\\Windows\\System32\\tar.exe";

  // Extract node.exe: unpack the whole zip into a temp dir
  const tmp = join(CACHE, "node-extract");
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  sh(BSDTAR, ["-xf", zipPath, "-C", tmp]);
  const inner = join(tmp, `node-v${NODE_VERSION}-win-x64`);
  const exe = join(STAGE, "node.exe");
  rmSync(exe, { force: true });
  copyFileSync(join(inner, "node.exe"), exe);

  // ── Zip packaging ────────────────────────────────────────
  const outZip = join(ROOT, "dist", `moventum-portable-${PKG.version}.zip`);
  rmSync(outZip, { force: true });
  sh(BSDTAR, ["-a", "-c", "-f", outZip, "-C", join(ROOT, "dist"), "moventum-portable"]);
  console.log("DONE →", outZip);
}

run().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
