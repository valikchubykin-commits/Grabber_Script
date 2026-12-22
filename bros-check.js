"use strict";

const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const ROOT = __dirname;
const LOG_DIR = path.join(ROOT, "logs");
const SHELL_FILE = path.join(LOG_DIR, "shell");
const PACK = path.join(ROOT, "..", "bros-mtt-pack");
const REFRESH_MS = 5 * 60 * 1000;

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  const text = fs.readFileSync(filePath, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    const key = trimmed.slice(0, eq).trim();
    let val = trimmed.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

function grafanaUrl() {
  return String(process.env.BROS_GRAFANA_URL || "").trim().replace(/\/$/, "");
}

async function fetchGrafanaLogText() {
  const base = grafanaUrl();
  const token = String(process.env.BROS_GRAFANA_TOKEN || "").trim();
  const user = String(process.env.BROS_GRAFANA_USER || "").trim();
  const pass = String(process.env.BROS_GRAFANA_PASSWORD || "").trim();
  if (!base) throw new Error("В grafana.env нет BROS_GRAFANA_URL");
  if (!token && !(user && pass)) {
    throw new Error("Для Grafana нужен BROS_GRAFANA_TOKEN или BROS_GRAFANA_USER и BROS_GRAFANA_PASSWORD");
  }
  const uid = String(process.env.BROS_GRAFANA_DS_UID || "P8E80F9AEF21F6940").trim();
  const minutes = Math.max(5, Number(process.env.BROS_GRAFANA_WINDOW_MIN || 30) || 30);
  const end = Date.now();
  const start = end - minutes * 60 * 1000;
  const query =
    String(process.env.BROS_LOKI_QUERY || "").trim() ||
    '{namespace="shell", app="pokerbros-i"} |~ "Sniff:|HUB SEND:" | logfmt | line_format `{{.msg}}`';
  const limit = Math.max(100, Number(process.env.BROS_GRAFANA_LIMIT || 5000) || 5000);
  const url =
    `${base}/api/datasources/proxy/uid/${encodeURIComponent(uid)}/loki/api/v1/query_range` +
    `?query=${encodeURIComponent(query)}&start=${start * 1e6}&end=${end * 1e6}&limit=${limit}&direction=backward`;
  const headers = { accept: "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  else headers.authorization = `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
  const res = await fetch(url, { headers });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Grafana ${res.status}: ${body.slice(0, 180)}`);
  }
  const data = await res.json();
  const rows = [];
  for (const stream of (data.data && data.data.result) || []) {
    for (const value of stream.values || []) {
      const ts = Number(value[0]) || 0;
      const line = String(value[1] || "").trim();
      if (line) rows.push([ts, line]);
    }
  }
  rows.sort((a, b) => a[0] - b[0]);
  console.log(`[scan] grafana pokerbros-i ${rows.length} строк / ${minutes}м`);
  if (!rows.length) throw new Error(`В Grafana нет строк Sniff/HUB за ${minutes}м`);
  return rows.map((row) => row[1]).join("\n");
}

function writeShell(text) {
  fs.mkdirSync(LOG_DIR, { recursive: true });
  const part = SHELL_FILE + ".part";
  fs.writeFileSync(part, text.endsWith("\n") ? text : text + "\n", "utf8");
  fs.copyFileSync(part, SHELL_FILE);
  fs.unlinkSync(part);
}

function nodeBin() {
  const portable = path.join(PACK, "node", "node.exe");
  if (fs.existsSync(portable)) return portable;
  return process.execPath;
}

function childEnv() {
  const env = { ...process.env };
  for (const key of [
    "TELEGRAM_BOT_TOKEN",
    "TELEGRAM_CHAT_ID",
    "BROS_GRAFANA_URL",
    "BROS_GRAFANA_TOKEN",
    "BROS_GRAFANA_USER",
    "BROS_GRAFANA_PASSWORD",
    "BROS_LOG_DIR",
    "BROS_LOG_FILE",
    "BROS_MTT_HTML",
    "BROS_CASH_HTML",
    "BROS_SCAN_INTERVAL_MIN",
  ]) {
    delete env[key];
  }
  const modules = path.join(PACK, "node_modules");
  env.NODE_PATH = env.NODE_PATH ? `${modules}${path.delimiter}${env.NODE_PATH}` : modules;
  return env;
}

const children = [];

function startChild(tag, cwd, args) {
  const child = spawn(nodeBin(), args, {
    cwd,
    env: childEnv(),
    stdio: "inherit",
    windowsHide: false,
  });
  child.on("exit", (code) => {
    console.log(`[${tag}] завершился, код ${code}`);
  });
  children.push(child);
  console.log(`[${tag}] запущен`);
}

let started = false;

function startScanners() {
  if (started) return;
  started = true;
  startChild("mtt", path.join(ROOT, "mtt"), ["bros-mtt-bot.js", "--bot"]);
  startChild("cash", path.join(ROOT, "cash"), ["bros-cash-html.js", "--panel"]);
}

async function refresh() {
  const text = await fetchGrafanaLogText();
  writeShell(text);
  console.log(`[scan] записан ${SHELL_FILE}`);
  startScanners();
}

async function loop() {
  try {
    await refresh();
  } catch (e) {
    console.error(`[scan] ${e && e.message ? e.message : e}`);
  }
}

loadEnvFile(path.join(ROOT, "grafana.env"));
console.log("[scan] источник: Grafana pokerbros-i");
loop();
setInterval(loop, REFRESH_MS);

function stop() {
  for (const child of children) {
    try {
      child.kill();
    } catch {
      // already gone
    }
  }
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
