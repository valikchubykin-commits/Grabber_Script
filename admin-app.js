"use strict";

const fs = require("fs");
const { readObject, writeAtomic } = require("./state-files");
const http = require("http");
const https = require("https");
const path = require("path");
const { spawn, execFileSync } = require("child_process");
const { ROOMS, roomByApp, checkLogin, fetchTables, fetchActiveTables, groupLobby } = require("./seating");
const { renderReport, parsingTargets, parsesAll } = require("./parser");
const clubSeen = require("./club-seen");
const { captureTables, publish, pagePath, EXPORT_DIR } = require("./report-store");
const activity = require("./activity-store");
const { publicView, updateSettings, applySnapshot, startLoops, sendTest } = require("./bros-alerts");
const { assertSheetReady, connectLanding, landingView, pauseSheetSync, publicLanding, sidebarSheets, setActiveTableLoader, setRescan, updateMatchedClubs } = require("./sheet-sync");

setActiveTableLoader(async (app) => {
  const access = readAccess();
  if (!(access.login && access.password)) return { ok: false, tables: [] };
  return fetchActiveTables(access.login, access.password, app);
});

setRescan(() => {
  collectReports().catch((err) => console.error("[scan]", err.message));
});

const ROOT = __dirname;
const OUT_DIR = path.join(ROOT, "output");
const xpokerMTT = require("./xpoker-mtt").createService("C:\\shellsU1\\u1\\tlogs", OUT_DIR);
const ACCESS_PATH = path.join(OUT_DIR, "admin-access.json");
const PICKS_PATH = path.join(OUT_DIR, "club-picks.json");
const SEEN_PATH = path.join(OUT_DIR, "club-seen.json");
const CLUBS_PORT = 9224;
const PORT = Number(process.env.BROS_ADMIN_PORT) || 8741;
const DEBUG_PORT = 9223;
const DEFAULT_URL = "https://grafana-shell.sp.aishells.com/";

function readAccess() {
  try {
    const raw = readObject(ACCESS_PATH, {});
    const url = String(raw.url || "").trim();
    return {
      url: /nadmin\.admin\.aishells\.pro/i.test(url) ? "" : url,
      login: String(raw.login || "").trim(),
      password: String(raw.password || ""),
      cookie: String(raw.cookie || ""),
      room: String(raw.room || "").trim(),
      rooms: Array.isArray(raw.rooms) ? raw.rooms : [],
    };
  } catch (err) {
    console.error("[access] " + err.message);
    throw err;
  }
}

function writeAccess(access) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const next = {
    url: String(access.url || "").trim(),
    login: String(access.login || "").trim(),
    password: String(access.password || ""),
    cookie: String(access.cookie || ""),
    room: String(access.room || "").trim(),
    rooms: Array.isArray(access.rooms) ? access.rooms : [],
  };
  writeAtomic(ACCESS_PATH, JSON.stringify(next, null, 2));
  return next;
}

function grafanaOrigin(url) {
  const value = String(url || "").trim() || DEFAULT_URL;
  const withScheme = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  const parsed = new URL(withScheme);
  return `${parsed.protocol}//${parsed.host}`;
}

function keepRoom(room) {
  const app = String(room && room.app || "").trim();
  const name = String(room && room.name || "").trim();
  if (/randomeco/i.test(`${app} ${name}`)) return false;
  return /-i$/i.test(app) || /-i$/i.test(name);
}

function appFromDashboard(dashboard) {
  let found = "";
  const walk = (list) => {
    for (const panel of list || []) {
      if (panel.panels) walk(panel.panels);
      for (const target of panel.targets || []) {
        const expr = String(target.expr || "");
        const match = expr.match(/\bapp="([^"]+)"/);
        if (match && !found) found = match[1];
      }
    }
  };
  walk(dashboard && dashboard.panels);
  return found;
}

function request(origin, method, requestPath, { body, cookie, timeout } = {}) {
  const host = new URL(origin);
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const headers = { accept: "application/json" };
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(payload.length);
    }
    if (cookie) headers.cookie = cookie;
    const req = https.request(
      {
        protocol: host.protocol,
        hostname: host.hostname,
        port: host.port || (host.protocol === "http:" ? 80 : 443),
        path: requestPath,
        method,
        headers,
        timeout: timeout || 20000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
          const setCookie = res.headers["set-cookie"] || [];
          const cookies = (Array.isArray(setCookie) ? setCookie : [setCookie])
            .map((item) => String(item).split(";")[0])
            .filter(Boolean);
          resolve({ status: res.statusCode || 0, json, cookies });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("Grafana не ответила")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

let browserCookieAt = 0;
let browserCookieValue = "";

function mergeCookie(current, pairs) {
  const jar = new Map();
  for (const part of String(current || "").split(";")) {
    const piece = part.trim();
    const eq = piece.indexOf("=");
    if (eq > 0) jar.set(piece.slice(0, eq), piece.slice(eq + 1));
  }
  for (const raw of pairs || []) {
    const pair = String(raw).split(";")[0].trim();
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq);
    if (name !== "grafana_session" && name !== "grafana_session_expiry") continue;
    jar.set(name, pair.slice(eq + 1));
  }
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function noteSession(res) {
  const incoming = (res && res.cookies || []).filter((item) => /^grafana_session(?:_expiry)?=/.test(item));
  if (!incoming.length) return readAccess();
  const saved = readAccess();
  const merged = mergeCookie(saved.cookie, incoming);
  if (!merged || merged === saved.cookie) return saved;
  return writeAccess({ ...saved, cookie: merged });
}

async function browserCookie(force) {
  if (!force && Date.now() - browserCookieAt < 20000) return browserCookieValue;
  browserCookieAt = Date.now();
  try {
    browserCookieValue = await browserGrafanaCookie();
  } catch {
    browserCookieValue = "";
  }
  return browserCookieValue;
}

function rememberBrowserCookie(cookie) {
  const saved = readAccess();
  if (!cookie || cookie === saved.cookie) return saved;
  return writeAccess({ ...saved, cookie });
}

let cookieOkUntil = 0;
let sessionGate = null;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function userOk(origin, cookie) {
  if (!cookie) return false;
  const res = await request(origin, "GET", "/api/user", { cookie, timeout: 10000 });
  noteSession(res);
  return res.status === 200;
}

async function openGrafanaOnce(origin) {
  const home = `${String(origin || DEFAULT_URL).replace(/\/$/, "")}/dashboards`;
  let version = null;
  try {
    version = await debugGet("/json/version");
  } catch {
    version = null;
  }
  if (!version && profileEdgeRunning("admin-window")) return;
  if (version) {
    let list = [];
    try {
      list = await debugGet("/json/list");
    } catch {
      list = [];
    }
    const pages = (Array.isArray(list) ? list : []).filter((item) => item.type === "page");
    if (pages.some((item) => /grafana-shell|keyckloak/i.test(item.url || ""))) return;
    if (version.webSocketDebuggerUrl) {
      await cdp(version.webSocketDebuggerUrl, "Target.createTarget", { url: home });
    }
    return;
  }
  const edge = edgeExecutable();
  if (!edge) return;
  const profile = path.join(OUT_DIR, "admin-window");
  fs.mkdirSync(profile, { recursive: true });
  const child = spawn(edge, [
    `--remote-debugging-port=${DEBUG_PORT}`,
    "--remote-allow-origins=*",
    `--user-data-dir=${profile}`,
    `--app=${home}`,
    "--disable-extensions",
    "--disable-sync",
    "--no-first-run",
    "--no-default-browser-check",
  ], { detached: true, stdio: "ignore", windowsHide: false });
  child.unref();
}

async function recoverGrafanaSession() {
  const saved = readAccess();
  const origin = grafanaOrigin(saved.url);
  let browser = "";
  try {
    browser = await browserGrafanaCookie();
  } catch {
    browser = "";
  }
  if (browser) rememberBrowserCookie(browser);
  if (browser && await userOk(origin, browser)) {
    cookieOkUntil = Date.now() + 60 * 1000;
    return readAccess();
  }
  await openGrafanaOnce(origin);
  for (let i = 0; i < 6; i += 1) {
    await sleep(1000);
    try {
      browser = await browserGrafanaCookie();
    } catch {
      browser = "";
    }
    if (!browser) continue;
    rememberBrowserCookie(browser);
    if (await userOk(origin, browser)) {
      cookieOkUntil = Date.now() + 60 * 1000;
      return readAccess();
    }
  }
  return readAccess();
}

function ensureGrafanaSession() {
  if (!sessionGate) {
    sessionGate = recoverGrafanaSession().finally(() => {
      sessionGate = null;
    });
  }
  return sessionGate;
}

async function grafanaSession(access, force) {
  const origin = grafanaOrigin(access.url);
  const saved = readAccess();
  if (!force && saved.cookie && Date.now() < cookieOkUntil) {
    return { origin, cookie: saved.cookie };
  }
  if (!force && saved.cookie && await userOk(origin, saved.cookie)) {
    cookieOkUntil = Date.now() + 60 * 1000;
    return { origin, cookie: readAccess().cookie || saved.cookie };
  }
  cookieOkUntil = 0;
  const recovered = await ensureGrafanaSession();
  if (!recovered.cookie) throw new Error("Сессия Grafana закончилась. Войди через OAuth ещё раз.");
  return { origin, cookie: recovered.cookie };
}

async function loadRooms(access) {
  if (!access.cookie && (!access.login || !access.password)) {
    return { ok: false, error: "Нужен вход через OAuth", rooms: [] };
  }
  try {
    const session = await grafanaSession(access);
    let search = await request(session.origin, "GET", "/api/search?type=dash-db&limit=200", {
      cookie: session.cookie,
    });
    noteSession(search);
    if (search.status === 401 || search.status === 403) {
      cookieOkUntil = 0;
      const again = await grafanaSession(access, true);
      search = await request(again.origin, "GET", "/api/search?type=dash-db&limit=200", { cookie: again.cookie });
      noteSession(search);
    }
    if (search.status === 401 || search.status === 403) {
      const expired = access.cookie ? "Сессия Grafana закончилась. Войди через OAuth ещё раз." : "Grafana не пустила к списку дашбордов.";
      return { ok: false, error: expired, rooms: [] };
    }
    const items = Array.isArray(search.json) ? search.json : [];
    const logs = items.filter((item) => item && /logs$/i.test(String(item.title || "")));
    const found = await Promise.all(logs.map(async (item) => {
      const full = await request(
        session.origin,
        "GET",
        `/api/dashboards/uid/${encodeURIComponent(item.uid)}`,
        { cookie: session.cookie }
      );
      const app = appFromDashboard(full.json && full.json.dashboard);
      if (!app) return null;
      return {
        name: String(item.title).replace(/\s+logs$/i, ""),
        app,
        uid: item.uid,
      };
    }));
    const rooms = found.filter(keepRoom);
    rooms.sort((a, b) => a.name.localeCompare(b.name));
    if (!rooms.length) return { ok: false, error: "В Grafana нет дашбордов логов рум.", rooms: [] };
    return { ok: true, error: "", rooms };
  } catch (err) {
    return { ok: false, error: err.message || "Нет связи с Grafana", rooms: [] };
  }
}

let roomCache = [];

function knownRooms(access) {
  const source = roomCache.length
    ? roomCache
    : (access && Array.isArray(access.rooms) ? access.rooms : []);
  const rooms = source.filter(keepRoom);
  if (rooms.length) roomCache = rooms;
  return rooms;
}

function rememberRooms(rooms) {
  roomCache = rooms || [];
  return roomCache;
}

async function roomsFor(access) {
  const known = knownRooms(access);
  if (known.length) return { ok: true, error: "", rooms: known };
  const loaded = await loadRooms(access);
  if (loaded.ok) rememberRooms(loaded.rooms);
  return loaded;
}

function publicState(access, rooms, error) {
  const selected = rooms.some((room) => room.app === access.room)
    ? access.room
    : (rooms[0] && rooms[0].app) || "";
  const selectedRoom = rooms.find((room) => room.app === selected);
  return {
    ok: !error,
    url: access.url || DEFAULT_URL,
    login: access.login,
    connected: Boolean((access.cookie || (access.login && access.password)) && rooms.length),
    rooms: rooms.map((room) => ({
      name: room.name,
      app: room.app,
      logo: room.logo || "",
      selected: room.app === selected,
    })),
    selected,
    selectedName: selectedRoom ? selectedRoom.name : "",
    error: error || "",
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(data));
}

const sideRooms = JSON.stringify(ROOMS.map(({ app, name, logo }) => ({ app, name, logo })));
const PAGE = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>table parser</title>
<script>
try {
  var savedTheme = localStorage.getItem("bros-theme");
  document.documentElement.setAttribute("data-theme", savedTheme === "light" ? "light" : "dark");
} catch (e) {}
</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/theme.css">
<script src="/sidebar.js"></script>
</head>
<body>
<div class="sd-app">
<aside class="sd-side"></aside>
<div class="sd-main">
<header class="sd-top">
  <div class="sd-grow">
    <h1 id="screen-title">Обзор и алерты</h1>
    <p id="lead">Открываю сохранённый вход…</p>
  </div>
  <button id="grab-update" class="ghost" type="button" disabled>Обновить скрипт</button>
  <button id="grab-back" class="ghost" type="button" hidden>Откатить</button>
  <script src="/update-ui.js" defer></script>
  <span class="sd-pill" id="top-sheets">0 акт.</span>
  <button type="button" id="theme" aria-label="Переключить тему"><span class="thumb" aria-hidden="true"></span></button>
</header>
<div id="grab-status" role="status" hidden style="padding:10px 20px;background:var(--sd-card);color:var(--sd-text);overflow-wrap:anywhere"></div>
<p class="error" id="error"></p>
<div class="sd-body">
  <div id="parser">
  <form id="access" hidden>
    <label>Логин HammerFell<input name="login" autocomplete="username"></label>
    <label>Пароль<input name="password" type="password" autocomplete="current-password"></label>
    <div class="row"><button class="primary" type="submit">Войти</button></div>
  </form>
  <div id="picker" hidden>
    <div class="sd-rooms" id="rooms"></div>
    <div class="sd-split">
    <section class="alerts" id="alerts">
      <div class="alerts-top">
        <div>
          <p class="kicker">Telegram</p>
          <h2>Алерты Bros</h2>
        </div>
        <p class="alerts-pill" id="alerts-pill">Bros</p>
      </div>
      <p class="alerts-note">Кэш приходит в чат Bros Cash, турниры — в чат Bros MTT. Кэш молчит, пока за столом меньше порога. Турнир уходит сразу, как появится. Берутся только отмеченные клубы Bros.</p>
      <div class="alert-lines">
        <button type="button" class="alert-line" id="alert-cash" aria-pressed="true">
          <span class="alert-copy"><strong>Кэш</strong><small id="alert-cash-state">проверяю чат</small></span>
          <span class="switch" aria-hidden="true"><span></span></span>
        </button>
        <button type="button" class="alert-line" id="alert-mtt" aria-pressed="true">
          <span class="alert-copy"><strong>MTT</strong><small id="alert-mtt-state">проверяю чат</small></span>
          <span class="switch" aria-hidden="true"><span></span></span>
        </button>
      </div>
      <div class="alert-step">
        <div>
          <strong>Игроков для алерта</strong>
          <p>Пока за кэш-столом меньше этого числа, сообщение не уходит.</p>
        </div>
        <div class="stepper">
          <button type="button" id="alert-minus" aria-label="Меньше">−</button>
          <strong id="alert-count">2</strong>
          <button type="button" id="alert-plus" aria-label="Больше">+</button>
        </div>
      </div>
      <div class="alert-checks">
        <button type="button" class="check" id="alert-test-cash">Проверить кэш</button>
        <button type="button" class="check" id="alert-test-mtt">Проверить MTT</button>
      </div>
      <p class="alerts-test" id="alert-test"></p>
      <p class="alerts-foot" id="alerts-foot"></p>
      <div class="row links"><button type="button" id="export">Выгрузка</button></div>
    </section>
    <section class="sd-card" id="room-live">
      <p class="kicker">Сводка</p>
      <h2>Рума</h2>
      <p class="meta">Ожидаю снимок лобби…</p>
    </section>
    </div>
  </div>
  </div>
  <section id="landing" hidden>
    <div id="landing-list">
      <p id="landing-lead" class="meta">Сначала выбери руму, потом ссылку и вкладку. У каждой таблицы свои лимиты посадки и свой журнал.</p>
      <form id="landing-form">
        <div id="sheet-list"></div>
        <section class="sd-card">
          <p class="kicker">Подключить таблицу</p>
          <div class="room-pick">
            <span class="room-pick-label">Рума</span>
            <div class="room-choices" id="add-room-choices"></div>
          </div>
          <div class="sheet-add">
            <label>Ссылка на таблицу<input id="landing-url" autocomplete="off" placeholder="https://docs.google.com/spreadsheets/d/…"></label>
            <label>Вкладка<input id="landing-tab" autocomplete="off" placeholder="точное имя листа"></label>
            <button class="primary" type="button" id="sheet-add">Добавить</button>
          </div>
        </section>
      </form>
      <p class="alerts-test" id="landing-status"></p>
      <section class="sd-card sd-key">
        <div class="sd-grow">
          <p class="kicker">Ключ</p>
          <h2 id="landing-key">Проверяю key.json…</h2>
          <p class="alerts-note">Пишется только колонка A включённой вкладки.</p>
        </div>
        <button type="button" class="ghost" id="copy-key">Копировать</button>
      </section>
    </div>
    <div id="landing-sheet" hidden>
      <div class="sd-work">
      <div class="sd-settings">
      <button type="button" class="ghost sheet-back" id="sheet-back">К списку</button>
      <h2 id="sheet-title">Таблица</h2>
      <p id="sheet-meta"></p>
      <button type="button" class="alert-line" id="sheet-on" aria-pressed="true">
        <span class="alert-copy"><strong>Таблица включена</strong><small>Выключенная таблица не читается и не сажает аккаунты</small></span>
        <span class="switch" aria-hidden="true"><span></span></span>
      </button>
      <div class="sd-steps">
      <div class="alert-step">
        <strong>NLH за стол</strong>
        <div class="stepper">
          <button type="button" id="nlh-minus" aria-label="Меньше NLH">−</button>
          <strong id="nlh-count">1</strong>
          <button type="button" id="nlh-plus" aria-label="Больше NLH">+</button>
        </div>
      </div>
      <div class="alert-step">
        <strong>PLO за стол</strong>
        <div class="stepper">
          <button type="button" id="plo-minus" aria-label="Меньше PLO">−</button>
          <strong id="plo-count">1</strong>
          <button type="button" id="plo-plus" aria-label="Больше PLO">+</button>
        </div>
      </div>
      <div class="alert-step">
        <strong title="Включать аккаунт, когда за столом уже сидит столько игроков. 0 — можно сажать и за пустой стол.">msp</strong>
        <div class="stepper">
          <button type="button" id="msp-minus" aria-label="Меньше msp">−</button>
          <strong id="msp-count">0</strong>
          <button type="button" id="msp-plus" aria-label="Больше msp">+</button>
        </div>
      </div>
      </div>
      <div class="alert-step ignore-step">
        <label class="ignore-rows">Игнорировать ячейки<input id="ignore-rows" inputmode="text" autocomplete="off" placeholder="30-50"></label>
      </div>
      <p class="hint" id="ignore-hint"></p>
      <button type="button" class="alert-line" id="landing-dry" aria-pressed="false">
        <span class="alert-copy"><strong>Проверка без записи</strong><small>Совпадения видны в журнале, колонка A не меняется</small></span>
        <span class="switch" aria-hidden="true"><span></span></span>
      </button>
      <p class="sd-dry" id="dry-badge" hidden>Проверка без записи</p>
      <p class="alerts-test" id="sheet-status"></p>
      <label class="pid-find">Найти PID<input id="pid-search" autocomplete="off" placeholder="3445836"></label>
      <div id="pid-card" hidden></div>
      <button type="button" class="primary scan-now" id="scan-sheet">Сканировать снова</button>
      </div>
      <div class="sd-logwrap">
        <div class="sd-logbar" id="log-filters">
          <button type="button" class="on" data-log="all">Все</button>
          <button type="button" data-log="sheet">Sheet</button>
          <button type="button" data-log="seat">Посадки</button>
          <button type="button" data-log="err">Ошибки</button>
          <button type="button" id="log-copy">Копировать</button>
          <button type="button" id="log-clear">Очистить</button>
        </div>
        <div id="landing-log" class="log-panel"></div>
      </div>
      </div>
    </div>
  </section>
</div>
</div>
</div>
<div class="sd-toast" id="toast" hidden></div>
<script>
const accessForm = document.getElementById("access");
const picker = document.getElementById("picker");
const roomsEl = document.getElementById("rooms");
const errorEl = document.getElementById("error");
const lead = document.getElementById("lead");

function showError(text) { errorEl.textContent = text || ""; }

function showAccess(state) {
  picker.hidden = true;
  accessForm.hidden = false;
  lead.textContent = "Вход один на все румы. Потом нажми руму — откроются её клубы и столы.";
  if (state && state.login && state.login.indexOf("@") < 0) accessForm.login.value = state.login;
}

function showRooms(state) {
  accessForm.hidden = true;
  picker.hidden = false;
  selectedName = state.selectedName || "";
  selectedApp = "";
  for (const room of state.rooms || []) if (room.selected) selectedApp = room.app;
  lead.textContent = selectedName
    ? "Выбрана рума " + selectedName + "."
    : "Нажми руму, чтобы открыть её клубы.";
  const parsing = {};
  for (const item of state.parsing || []) parsing[item.app] = item;
  paintSummaryRoom(state);
  roomsEl.innerHTML = "";
  for (const room of state.rooms || []) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "room" + (room.selected ? " selected" : "");
    button.dataset.app = room.app;
    const mark = document.createElement("img");
    mark.className = "room-logo";
    mark.width = 48;
    mark.height = 48;
    mark.alt = "";
    mark.src = room.logo || "";
    mark.addEventListener("error", () => {
      const fallback = document.createElement("span");
      fallback.className = "room-logo fallback";
      fallback.textContent = (room.name || "?").trim().charAt(0).toUpperCase() || "?";
      mark.replaceWith(fallback);
    });
    const label = document.createElement("span");
    label.className = "name";
    label.textContent = room.name;
    const status = document.createElement("span");
    status.className = "status";
    fillStatus(status, parsing[room.app]);
    const go = document.createElement("span");
    go.className = "sd-go";
    go.textContent = "Клубы →";
    button.appendChild(mark);
    button.appendChild(label);
    button.appendChild(status);
    button.appendChild(go);
    button.addEventListener("click", () => choose(room.app, room.name));
    roomsEl.appendChild(button);
  }
}

let sessionOn = false;
let selectedApp = "";
let selectedName = "";

function fillStatus(node, info) {
  node.replaceChildren();
  if (info && (info.stale || Date.now() - info.scannedAt > 15 * 60000)) {
    node.textContent = "Нет свежих данных";
    return;
  }
  if (info && info.all) {
    const chip = document.createElement("span");
    chip.className = "sd-badge";
    chip.textContent = "Всё";
    node.appendChild(chip);
    return;
  }
  for (const item of (info && info.items) || []) {
    const chip = document.createElement("span");
    chip.className = "sd-badge";
    chip.textContent = item.name + " · " + item.kinds;
    node.appendChild(chip);
  }
}

function paintSummaryRoom(state) {
  const room = document.getElementById("room-live");
  room.querySelector("h2").textContent = selectedName || "Рума";
  const info = (state.parsing || []).find((item) => item.app === selectedApp);
  const note = room.querySelector(".meta");
  if (!info || !info.stats) {
    note.textContent = info && info.stale ? "Лобби недоступно. Свежих данных нет." : "Снимка пока нет. Открой клубы для обновления.";
    return;
  }
  const stats = info.stats;
  const stale = info.stale || Date.now() - info.scannedAt > 15 * 60000;
  note.textContent = "Клубы " + stats.inParser + " из " + stats.total + " · Кэш " + stats.cashTables +
    " · МТТ " + stats.mttTables + ". " + (stale ? "Данные устарели. " : "") +
    "Снимок " + new Date(info.scannedAt).toLocaleString("ru-RU");
}

function paintParsing(state) {
  const parsing = {};
  for (const item of state.parsing || []) parsing[item.app] = item;
  for (const button of roomsEl.querySelectorAll("button.room")) {
    const status = button.querySelector(".status");
    if (status) fillStatus(status, parsing[button.dataset.app]);
  }
  paintSummaryRoom(state);
}

async function refresh(follow) {
  try {
    const res = await fetch("/api/state");
    const state = await res.json();
    if (!res.ok || !state || typeof state.connected !== "boolean") {
      showError((state && state.error) || "Сессия сохранена, список рум сейчас не открылся.");
      return;
    }
    showError(state.error);
    if (state.connected) {
      sessionOn = true;
      if (roomsEl.querySelector("button.room")) paintParsing(state);
      else showRooms(state);
      if (follow < 2) setTimeout(() => refresh(follow + 1), 2500);
      return;
    }
    if (!sessionOn) showAccess(state);
  } catch (err) {
    showError("Нет связи с приложением. Вход сохранён.");
  }
}

accessForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  showError("");
  lead.textContent = "Проверяю вход…";
  const res = await fetch("/api/access", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      login: accessForm.login.value,
      password: accessForm.password.value,
    }),
  });
  const state = await res.json();
  showError(state.error);
  if (state.connected) { sessionOn = true; showRooms(state); Sidebar.refresh(); refresh(0); }
  else showAccess(state);
});

function choose(app) {
  return Sidebar.go("room", app);
}

document.getElementById("export").addEventListener("click", () => {
  fetch("/api/export", { method: "POST" });
});

const themeButton = document.getElementById("theme");
const themeQuery = window.matchMedia("(prefers-color-scheme: dark)");

function activeTheme() {
  return document.documentElement.dataset.theme === "light" ? "light" : "dark";
}

function paintTheme() {
  const dark = activeTheme() === "dark";
  themeButton.setAttribute("aria-label", dark ? "Включить светлую тему" : "Включить тёмную тему");
  themeButton.setAttribute("aria-pressed", dark ? "true" : "false");
}

themeButton.addEventListener("click", () => {
  const next = activeTheme() === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("bros-theme", next);
  paintTheme();
});

themeQuery.addEventListener("change", () => {
  if (!document.documentElement.dataset.theme) paintTheme();
});

paintTheme();

const alertCash = document.getElementById("alert-cash");
const alertMtt = document.getElementById("alert-mtt");
const alertCount = document.getElementById("alert-count");
const alertFoot = document.getElementById("alerts-foot");
let alertState = { alertPlayers: 2, cashOn: true, mttOn: true };

function alertWhen(ms) {
  if (!ms) return "пока тихо";
  const date = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return p(date.getDate()) + "." + p(date.getMonth() + 1) + " " + p(date.getHours()) + ":" + p(date.getMinutes());
}

function paintAlerts(data) {
  alertState = data;
  alertCount.textContent = String(data.alertPlayers || 2);
  alertCash.setAttribute("aria-pressed", data.cashOn ? "true" : "false");
  alertMtt.setAttribute("aria-pressed", data.mttOn ? "true" : "false");
  alertCash.classList.toggle("on", Boolean(data.cashOn));
  alertMtt.classList.toggle("on", Boolean(data.mttOn));
  document.getElementById("alert-cash-state").textContent = !data.cashReady ? "чат не найден" : data.cashListen ? "чат подключён" : "кнопку слушает другое окно";
  document.getElementById("alert-mtt-state").textContent = !data.mttReady ? "чат не найден" : data.mttListen ? "чат подключён" : "кнопку слушает другое окно";
  const bits = [];
  bits.push("Кэш: " + (data.cashTables || 0) + " ст., последнее " + alertWhen(data.lastCashAt));
  bits.push("MTT: " + (data.mttTables || 0) + " турн., последнее " + alertWhen(data.lastMttAt));
  bits.push(data.seededCash ? "Первый снимок уже запомнен, дальше уходит только новое." : "Первый снимок запомнит лобби и не пришлёт пачку.");
  alertFoot.textContent = bits.join("\\n");
  if (data.cashError || data.mttError) {
    alertFoot.textContent += " Ошибка отправки в Telegram. Проверьте настройки чата.";
  }
}

async function saveAlerts(patch) {
  try {
    const res = await fetch("/api/alerts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    paintAlerts(data);
  } catch (err) {
    alertFoot.textContent = "Настройки не сохранены. " + err.message;
  }
}

alertCash.addEventListener("click", () => saveAlerts({ cashOn: !alertState.cashOn }));
alertMtt.addEventListener("click", () => saveAlerts({ mttOn: !alertState.mttOn }));
document.getElementById("alert-minus").addEventListener("click", () => saveAlerts({ alertPlayers: (alertState.alertPlayers || 2) - 1 }));
document.getElementById("alert-plus").addEventListener("click", () => saveAlerts({ alertPlayers: (alertState.alertPlayers || 2) + 1 }));

async function testAlert(kind, button) {
  const note = document.getElementById("alert-test");
  button.disabled = true;
  note.className = "alerts-test";
  note.textContent = "Отправляю…";
  try {
    const res = await fetch("/api/alerts/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: kind }),
    });
    const data = await res.json();
    note.className = data.ok ? "alerts-test ok" : "alerts-test bad";
    note.textContent = data.ok ? (kind === "cash" ? "Кэш: сообщение ушло в Telegram." : "MTT: сообщение ушло в Telegram.") : (data.error || "Не отправилось");
  } catch (e) {
    note.className = "alerts-test bad";
    note.textContent = "Нет связи с приложением.";
  }
  button.disabled = false;
}

document.getElementById("alert-test-cash").addEventListener("click", (event) => testAlert("cash", event.currentTarget));
document.getElementById("alert-test-mtt").addEventListener("click", (event) => testAlert("mtt", event.currentTarget));
async function refreshAlerts() {
  try {
    const data = await (await fetch("/api/alerts")).json();
    if (!data.ok) throw new Error(data.error);
    paintAlerts(data);
  } catch (err) {
    alertFoot.textContent = "Не удалось получить статус Telegram. " + err.message;
  }
}
refreshAlerts();
setInterval(() => {
  if (sessionOn && !document.hidden && !landingOn) {
    refresh(2);
    refreshAlerts();
  }
}, 60000);

const parserPane = document.getElementById("parser");
const landingPane = document.getElementById("landing");
const landingUrl = document.getElementById("landing-url");
const landingTab = document.getElementById("landing-tab");
const landingDry = document.getElementById("landing-dry");
const landingStatus = document.getElementById("landing-status");
const landingKey = document.getElementById("landing-key");
const landingLog = document.getElementById("landing-log");
let landingOn = false;
let sheetEnabled = true;
let landingTimer = 0;
let nlhBots = 1;
let ploBots = 1;
let msp = 0;
let sheets = [];
let openSheetKey = "";
let openAfterSave = "";
let draftRoom = "";
const ROOM_LIST = ${sideRooms};

function paintDry() {
  landingDry.setAttribute("aria-pressed", landingOn ? "true" : "false");
  landingDry.classList.toggle("on", landingOn);
  const onButton = document.getElementById("sheet-on");
  onButton.setAttribute("aria-pressed", sheetEnabled ? "true" : "false");
  onButton.classList.toggle("on", sheetEnabled);
  const badge = document.getElementById("dry-badge");
  if (badge) badge.hidden = !landingOn;
}

function paintBots() {
  document.getElementById("nlh-count").textContent = String(nlhBots);
  document.getElementById("plo-count").textContent = String(ploBots);
  document.getElementById("msp-count").textContent = String(msp);
}

function mspHint() {
  if (msp > 0) return " msp " + msp + ": включать, когда за столом уже " + msp + ".";
  return " msp 0: можно сажать и за пустой стол.";
}

function sheetKey(url, tab) {
  const match = String(url || "").match(/\\/spreadsheets\\/d\\/([a-zA-Z0-9-_]+)/);
  return (match ? match[1] : String(url || "").trim()) + "::" + String(tab || "").trim();
}

function sheetHint(url) {
  const match = String(url || "").match(/\\/spreadsheets\\/d\\/([a-zA-Z0-9-_]+)/);
  if (!match) return "нет ссылки";
  const id = match[1];
  return id.length > 8 ? "…" + id.slice(-8) : id;
}

function roomNameOf(app) {
  const hit = ROOM_LIST.find((room) => room.app === app);
  return hit ? hit.name : "";
}

function paintRoomChoices(box, selected, onPick) {
  if (!box) return;
  box.replaceChildren();
  for (const room of ROOM_LIST) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "room-choice" + (room.app === selected ? " on" : "");
    button.textContent = room.name;
    button.addEventListener("click", () => onPick(room.app));
    box.appendChild(button);
  }
}

function paintAddRooms() {
  paintRoomChoices(document.getElementById("add-room-choices"), draftRoom, (app) => {
    draftRoom = app;
    paintAddRooms();
  });
}

function sheetLogo(room) {
  const name = roomNameOf(room);
  if (!room) {
    const empty = document.createElement("span");
    empty.className = "room-logo sheet-logo fallback";
    empty.textContent = "?";
    return empty;
  }
  const mark = document.createElement("img");
  mark.className = "room-logo sheet-logo";
  mark.width = 42;
  mark.height = 42;
  mark.alt = "";
  mark.addEventListener("error", () => {
    const fallback = document.createElement("span");
    fallback.className = "room-logo sheet-logo fallback";
    fallback.textContent = (name || "?").trim().charAt(0).toUpperCase() || "?";
    mark.replaceWith(fallback);
  });
  mark.src = "/logos/" + encodeURIComponent(room) + ".png";
  return mark;
}

function sheetLine(sheet) {
  const bits = [roomNameOf(sheet.room) || "рума не выбрана", "NLH " + (sheet.nlhBots || 1), "PLO " + (sheet.ploBots || 1)];
  if (sheet.msp) bits.push("msp " + sheet.msp);
  if (sheet.dryRun) bits.push("без записи");
  if (!sheet.on) bits.unshift("выключена");
  bits.push(sheetHint(sheet.url));
  return bits.join(" · ");
}

function markScreen(name) {
  const title = document.getElementById("screen-title");
  const names = { overview: "Обзор и алерты", landing: "Подключённые таблицы", sheet: "Рабочее место" };
  if (title) title.textContent = names[name] || name;
  lead.hidden = name !== "overview";
  Sidebar.screen(name === "overview" ? "overview" : "tables", name === "sheet" ? openSheetKey : "");
}

function applySheetPage() {
  const open = Boolean(openSheetKey);
  document.getElementById("landing-list").hidden = open;
  document.getElementById("landing-sheet").hidden = !open;
  if (!landingPane.hidden) markScreen(open ? "sheet" : "landing");
  paintSideSheets();
}

function paintSheets() {
  const list = document.getElementById("sheet-list");
  list.replaceChildren();
  if (!sheets.length) {
    const empty = document.createElement("p");
    empty.className = "sheet-empty";
    empty.textContent = "Пока нет таблиц. Сначала выбери руму, затем ссылку и вкладку.";
    list.appendChild(empty);
    return;
  }
  sheets.forEach((sheet, index) => {
    const row = document.createElement("div");
    row.className = "sheet-row" + (sheet.on ? "" : " off");
    const open = document.createElement("button");
    open.type = "button";
    open.className = "sheet-open";
    const title = document.createElement("strong");
    title.textContent = sheet.tab || "Вкладка не указана";
    const meta = document.createElement("small");
    meta.textContent = sheetLine(sheet);
    const copy = document.createElement("span");
    copy.className = "sheet-copy";
    copy.append(title, meta);
    open.append(sheetLogo(sheet.room), copy);
    open.addEventListener("click", () => showSheet(sheet.id || sheetKey(sheet.url, sheet.tab)));
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "sheet-toggle" + (sheet.on ? " on" : "");
    toggle.textContent = sheet.on ? "Выключить" : "Включить";
    toggle.addEventListener("click", () => {
      sheets[index].on = !sheets[index].on;
      saveSheets(false, sheets[index].on);
    });
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "sheet-remove";
    remove.textContent = "Убрать";
    remove.addEventListener("click", () => {
      if (remove.dataset.armed !== "1") {
        remove.dataset.armed = "1";
        remove.classList.add("armed");
        remove.textContent = "Точно убрать";
        setTimeout(() => {
          if (!remove.isConnected) return;
          remove.dataset.armed = "";
          remove.classList.remove("armed");
          remove.textContent = "Убрать";
        }, 2500);
        return;
      }
      if (openSheetKey === (sheet.id || sheetKey(sheet.url, sheet.tab))) openSheetKey = "";
      sheets.splice(index, 1);
      saveSheets(false, true);
    });
    row.append(open, toggle, remove);
    list.appendChild(row);
  });
  paintSideSheets();
}

function paintSideSheets() {
  const pill = document.getElementById("top-sheets");
  if (pill) pill.textContent = sheets.filter((sheet) => sheet.on).length + " акт.";
  Sidebar.sheets(sheets);
}

function paintDetail(sheet, data) {
  document.getElementById("sheet-title").textContent = sheet.tab || "Таблица";
  document.getElementById("sheet-meta").textContent = (roomNameOf(sheet.room) || "Рума не выбрана") + " · " + sheetHint(sheet.url);
  const ignoreInput = document.getElementById("ignore-rows");
  if (document.activeElement !== ignoreInput) ignoreInput.value = sheet.ignore || "";
  sheetEnabled = sheet.on !== false;
  landingOn = sheet.dryRun === true;
  nlhBots = sheet.nlhBots || 1;
  ploBots = sheet.ploBots || 1;
  msp = sheet.msp || 0;
  paintDry();
  paintBots();
  const status = document.getElementById("sheet-status");
  if (sheet.error) {
    status.className = "alerts-test bad";
    status.textContent = sheet.error;
  } else if (!sheetEnabled) {
    status.className = "alerts-test";
    status.textContent = "Таблица выключена. Скан её не читает.";
  } else if (landingOn) {
    status.className = "alerts-test ok";
    status.textContent = "Проверка без записи. Совпадения остаются в журнале этой таблицы." + mspHint();
  } else {
    status.className = "alerts-test ok";
    status.textContent = "За стол NLH садится до " + nlhBots + ", за PLO до " + ploBots + "." + mspHint();
  }
  paintPid(data);
  const query = document.getElementById("pid-search").value.trim();
  if (query && data.log && data.log.length) paintLog(data.log);
  else if (query) paintLog([], "В журнале этой таблицы пока нет строк с этим PID.");
  else paintLog(data.log, "Журнал этой таблицы появится после скана.");
}

function lineEnables(line) {
  const text = String(line || "");
  if (text.indexOf("колонка A = 1") >= 0) return true;
  if (text.indexOf("dry-run, A не менялась") >= 0) return true;
  return text.indexOf("включаю ") >= 0 && text.indexOf("включаю никого") < 0;
}

function lineClass(line) {
  const text = String(line || "");
  if (text.indexOf("не сел за стол") >= 0) return " log-err";
  if (lineEnables(text) || text.indexOf("сел за стол") >= 0) return " log-on";
  return "";
}

function lineMark(line) {
  const text = String(line || "");
  if (text.indexOf("не сел за стол") >= 0) return "bad";
  if (text.indexOf("сел за стол") >= 0) return "ok";
  return "";
}

let logFilter = "all";
let logStamp = "";
let logWatermark = "";
let lastLogLines = [];
let lastLogEmpty = "";
const LOG_CAP = 180;

function lineBucket(line) {
  const text = String(line || "");
  if (text.indexOf("не сел за стол") >= 0 || text.indexOf("[alert]") >= 0) return "err";
  if (text.indexOf("сел за стол") >= 0 || text.indexOf("жду посадку") >= 0) return "seat";
  if (text.indexOf("[sheet]") >= 0) return "sheet";
  return "other";
}

function paintLog(lines, emptyText) {
  lastLogLines = Array.isArray(lines) ? lines : [];
  lastLogEmpty = emptyText || "";
  let list = lastLogLines;
  if (logWatermark) {
    const at = list.lastIndexOf(logWatermark);
    list = at >= 0 ? list.slice(at + 1) : list;
  }
  if (logFilter !== "all") list = list.filter((line) => lineBucket(line) === logFilter);
  if (list.length > LOG_CAP) list = list.slice(-LOG_CAP);
  const stamp = logFilter + "\\n" + (list.length ? list.join("\\n") : (emptyText || ""));
  if (stamp === logStamp && landingLog.childElementCount) return;
  logStamp = stamp;
  landingLog.replaceChildren();
  const ready = list.length > 0;
  let fallback = emptyText || "";
  if (!ready && lastLogLines.length && logFilter !== "all") fallback = "В этом фильтре пусто.";
  const shown = ready ? list : [fallback];
  for (const line of shown) {
    const row = document.createElement("div");
    const mark = ready ? lineMark(line) : "";
    row.className = "log-line" + (ready ? lineClass(line) : "");
    if (mark) {
      const icon = document.createElement("span");
      icon.className = "log-mark " + mark;
      icon.textContent = mark === "ok" ? "✓" : "✕";
      row.appendChild(icon);
    }
    row.appendChild(document.createTextNode(line));
    landingLog.appendChild(row);
  }
}

function paintLanding(data) {
  if (!data) return;
  if (Array.isArray(data.sheets)) {
    sheets = data.sheets.map((sheet) => ({
      id: sheet.id || sheetKey(sheet.url, sheet.tab),
      url: sheet.url || "",
      tab: sheet.tab || "",
      room: sheet.room || "",
      on: sheet.on !== false,
      nlhBots: sheet.nlhBots || 1,
      ploBots: sheet.ploBots || 1,
      dryRun: sheet.dryRun === true,
      ignore: sheet.ignore || "",
      msp: sheet.msp || 0,
      error: sheet.error || "",
    }));
    if (openSheetKey && document.activeElement && document.activeElement.id === "ignore-rows") {
      const current = sheets.find((sheet) => sheet.id === openSheetKey);
      if (current) current.ignore = document.getElementById("ignore-rows").value.trim();
    }
    paintSheets();
  }
  landingKey.textContent = data.keyOk
    ? data.clientEmail
    : (data.keyError || "Положи key.json в папку приложения.");
  const enabled = sheets.filter((sheet) => sheet.on).length;
  landingStatus.className = "alerts-test" + (data.ok ? " ok" : data.error ? " bad" : "");
  if (!sheets.length) landingStatus.textContent = "Добавь таблицу: сначала рума, затем ссылка и вкладка.";
  else if (data.error) landingStatus.textContent = data.error;
  else landingStatus.textContent = "Подключено таблиц: " + enabled + ". У каждой свои лимиты и свой журнал.";
  if (openSheetKey && !sheets.some((sheet) => sheet.id === openSheetKey)) {
    openSheetKey = "";
    try { sessionStorage.removeItem("bros-sheet"); } catch (e) {}
  }
  applySheetPage();
  if (!openSheetKey) return;
  const current = data.sheet && data.sheet.id === openSheetKey
    ? data.sheet
    : sheets.find((sheet) => sheet.id === openSheetKey);
  if (current) paintDetail(current, data);
}

function paintPid(data) {
  const card = document.getElementById("pid-card");
  const query = document.getElementById("pid-search").value.trim();
  card.replaceChildren();
  if (!query) {
    card.hidden = true;
    return;
  }
  card.hidden = false;
  if (query.length < 3) {
    const note = document.createElement("p");
    note.textContent = "Введите хотя бы 3 символа PID.";
    card.appendChild(note);
    return;
  }
  if (data.searchError) {
    const note = document.createElement("p");
    note.textContent = data.searchError;
    card.appendChild(note);
    return;
  }
  const accounts = data.accounts || [];
  if (!accounts.length) {
    const note = document.createElement("p");
    note.textContent = "В таблице нет аккаунта с таким PID.";
    card.appendChild(note);
    return;
  }
  for (const account of accounts) {
    const block = document.createElement("div");
    block.className = "pid-hit";
    const lines = [
      (account.pid || query) + (account.on ? " · включён" : " · выключен"),
      "Таблица: " + (account.sheetTab || "—"),
      "Ник: " + (account.nick || "—"),
      "Клуб: " + (account.club || "—"),
      "Тип: " + (account.game || "—"),
      "Лимиты: " + (account.limits || "—"),
    ];
    for (const line of lines) {
      const row = document.createElement("p");
      row.textContent = line;
      block.appendChild(row);
    }
    card.appendChild(block);
  }
}

let landingRequest = 0;
async function loadLanding() {
  const requestId = ++landingRequest;
  try {
    const params = [];
    if (openSheetKey) params.push("sheet=" + encodeURIComponent(openSheetKey));
    const query = openSheetKey ? document.getElementById("pid-search").value.trim() : "";
    if (query) params.push("pid=" + encodeURIComponent(query));
    const path = params.length ? "/api/landing?" + params.join("&") : "/api/landing";
    const res = await fetch(path);
    const data = await res.json();
    if (requestId === landingRequest) paintLanding(data);
  } catch (err) {
    if (requestId !== landingRequest) return;
    landingStatus.className = "alerts-test bad";
    landingStatus.textContent = "Нет связи с приложением.";
  }
}

function showSheet(id) {
  openSheetKey = id || "";
  try {
    if (openSheetKey) sessionStorage.setItem("bros-sheet", openSheetKey);
    else sessionStorage.removeItem("bros-sheet");
  } catch (e) {}
  applySheetPage();
  loadLanding();
}

function showSheetList() {
  showSheet("");
}

function showPane(name) {
  const landing = name === "landing";
  parserPane.hidden = landing;
  landingPane.hidden = !landing;
  markScreen(landing ? (openSheetKey ? "sheet" : "landing") : "overview");
  try { sessionStorage.setItem("bros-pane", landing ? "landing" : "parser"); } catch (e) {}
  clearInterval(landingTimer);
  if (landing) {
    applySheetPage();
    loadLanding();
    landingTimer = setInterval(() => loadLanding(), 4000);
  }
}

landingDry.addEventListener("click", () => {
  const current = sheets.find((sheet) => sheet.id === openSheetKey);
  if (!current) return;
  current.dryRun = !current.dryRun;
  landingOn = current.dryRun;
  paintDry();
  saveSheets(false, false);
});

document.getElementById("sheet-on").addEventListener("click", () => {
  const current = sheets.find((sheet) => sheet.id === openSheetKey);
  if (!current) return;
  current.on = !current.on;
  sheetEnabled = current.on;
  paintDry();
  saveSheets(false, current.on);
});

document.getElementById("sheet-back").addEventListener("click", () => showSheetList());

async function scanNow() {
  const buttons = [document.getElementById("scan-sheet")];
  const status = openSheetKey ? document.getElementById("sheet-status") : landingStatus;
  for (const button of buttons) button.disabled = true;
  status.className = "alerts-test";
  status.textContent = "Сканирую лобби…";
  try {
    const res = await fetch("/api/landing/scan", { method: "POST" });
    const data = await res.json();
    await loadLanding();
    if (!data.ok) {
      status.className = "alerts-test bad";
      status.textContent = data.error || "Скан не запустился";
    }
  } catch (err) {
    status.className = "alerts-test bad";
    status.textContent = "Нет связи с приложением.";
  }
  for (const button of buttons) button.disabled = false;
}

document.getElementById("scan-sheet").addEventListener("click", () => scanNow());

function stepBots(kind, delta) {
  const current = sheets.find((sheet) => sheet.id === openSheetKey);
  if (!current) return;
  if (kind === "nlh") current.nlhBots = Math.min(8, Math.max(1, (current.nlhBots || 1) + delta));
  else if (kind === "plo") current.ploBots = Math.min(8, Math.max(1, (current.ploBots || 1) + delta));
  else current.msp = Math.min(8, Math.max(0, (current.msp || 0) + delta));
  nlhBots = current.nlhBots;
  ploBots = current.ploBots;
  msp = current.msp || 0;
  paintBots();
  saveSheets(false, false);
}

function takeDraftSheet() {
  const url = landingUrl.value.trim();
  const tab = landingTab.value.trim();
  if (!draftRoom && !url && !tab) return "";
  if (!draftRoom) return "Сначала выбери руму.";
  if (!url || !tab) return "После румы нужны ссылка и точное имя вкладки.";
  const key = sheetKey(url, tab);
  if (!sheets.some((sheet) => (sheet.id || sheetKey(sheet.url, sheet.tab)) === key)) {
    sheets.push({ id: key, url, tab, room: draftRoom, on: true, nlhBots: 1, ploBots: 1, dryRun: false, ignore: "", msp: 0 });
    openAfterSave = key;
  }
  landingUrl.value = "";
  landingTab.value = "";
  draftRoom = "";
  paintAddRooms();
  return "";
}

async function saveSheets(includeDraft, check) {
  if (includeDraft) {
    const draftError = takeDraftSheet();
    if (draftError) {
      landingStatus.className = "alerts-test bad";
      landingStatus.textContent = draftError;
      return;
    }
  }
  const status = openSheetKey ? document.getElementById("sheet-status") : landingStatus;
  status.className = "alerts-test";
  status.textContent = check === false ? "Сохраняю…" : "Проверяю вкладку…";
  try {
    const res = await fetch("/api/landing", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        check: check !== false,
        sheets: sheets.map((sheet) => ({
          url: sheet.url,
          tab: sheet.tab,
          room: sheet.room || "",
          on: sheet.on !== false,
          nlhBots: sheet.nlhBots || 1,
          ploBots: sheet.ploBots || 1,
          dryRun: sheet.dryRun === true,
          ignore: sheet.ignore || "",
          msp: sheet.msp || 0,
        })),
      }),
    });
    await res.json();
    if (openAfterSave) {
      const key = openAfterSave;
      openAfterSave = "";
      showSheet(key);
      return;
    }
    await loadLanding();
  } catch (err) {
    status.className = "alerts-test bad";
    status.textContent = "Нет связи с приложением.";
  }
}

document.getElementById("nlh-minus").addEventListener("click", () => stepBots("nlh", -1));
document.getElementById("nlh-plus").addEventListener("click", () => stepBots("nlh", 1));
document.getElementById("plo-minus").addEventListener("click", () => stepBots("plo", -1));
document.getElementById("plo-plus").addEventListener("click", () => stepBots("plo", 1));
document.getElementById("msp-minus").addEventListener("click", () => stepBots("msp", -1));
document.getElementById("msp-plus").addEventListener("click", () => stepBots("msp", 1));
let ignoreTimer = 0;
const ignoreRows = document.getElementById("ignore-rows");
function rememberIgnore() {
  const current = sheets.find((sheet) => sheet.id === openSheetKey);
  if (!current) return;
  current.ignore = ignoreRows.value.trim();
}
function ignoreLooksOk(value) {
  const text = String(value || "").trim();
  if (!text) return true;
  return text.split(/[,;]+/).every((part) => /^\\s*\\d+\\s*(?:[-–]\\s*\\d+\\s*)?$/.test(part));
}
ignoreRows.addEventListener("input", () => {
  rememberIgnore();
  const hint = document.getElementById("ignore-hint");
  const ok = ignoreLooksOk(ignoreRows.value);
  ignoreRows.classList.toggle("bad", !ok);
  if (hint) hint.textContent = ok ? "" : "Формат: 30-50 или 30-50, 62";
  clearTimeout(ignoreTimer);
  ignoreTimer = setTimeout(() => saveSheets(false, false), 400);
});
ignoreRows.addEventListener("blur", () => {
  rememberIgnore();
  clearTimeout(ignoreTimer);
  saveSheets(false, false);
});
let pidTimer = 0;
document.getElementById("pid-search").addEventListener("input", () => {
  clearTimeout(pidTimer);
  pidTimer = setTimeout(() => loadLanding(), 250);
});
paintAddRooms();
document.getElementById("sheet-add").addEventListener("click", () => saveSheets(true));
document.getElementById("landing-form").addEventListener("submit", (event) => {
  event.preventDefault();
  saveSheets(true);
});

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch (e) {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.left = "-999px";
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try { ok = document.execCommand("copy"); } catch (err) { ok = false; }
    area.remove();
    return ok;
  }
}

function toast(text) {
  const node = document.getElementById("toast");
  if (!node) return;
  node.hidden = false;
  node.textContent = text;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { node.hidden = true; }, 1600);
}
document.getElementById("copy-key").addEventListener("click", async () => {
  const text = landingKey.textContent.trim();
  if (!text || text.indexOf("@") < 0) {
    toast("Ключ ещё не прочитан");
    return;
  }
  toast(await copyText(text) ? "Ключ скопирован" : "Не удалось скопировать");
});
document.getElementById("log-filters").addEventListener("click", (event) => {
  const button = event.target.closest("[data-log]");
  if (!button) return;
  logFilter = button.dataset.log;
  logStamp = "";
  document.querySelectorAll("[data-log]").forEach((node) => node.classList.toggle("on", node === button));
  paintLog(lastLogLines, lastLogEmpty);
});
document.getElementById("log-copy").addEventListener("click", async () => {
  const text = Array.from(landingLog.querySelectorAll(".log-line")).map((node) => node.textContent).join("\\n");
  toast(await copyText(text) ? "Журнал скопирован" : "Не удалось скопировать");
});
document.getElementById("log-clear").addEventListener("click", () => {
  logWatermark = lastLogLines.length ? lastLogLines[lastLogLines.length - 1] : "";
  logStamp = "";
  paintLog(lastLogLines, "Журнал скрыт. Новые строки появятся здесь.");
});

function navigatePane(target, id) {
  if (target === "tables") {
    openSheetKey = id;
    try { sessionStorage.setItem("bros-sheet", id); } catch {}
    showPane("landing");
  } else showPane("parser");
}

Sidebar.mount({ rooms: ROOM_LIST, showPane: navigatePane });
const startParams = new URLSearchParams(location.search);
if (startParams.has("pane")) {
  const pane = startParams.get("pane");
  let sheet = "";
  if (pane === "tables") {
    try { sheet = sessionStorage.getItem("bros-sheet") || ""; } catch {}
  }
  navigatePane(pane, sheet);
  history.replaceState(null, "", "/");
  if (pane !== "tables") loadLanding();
} else {
  try {
    if (sessionStorage.getItem("bros-pane") === "landing") navigatePane("tables", sessionStorage.getItem("bros-sheet") || "");
    else loadLanding();
  } catch (e) { loadLanding(); }
}

refresh(0);
</script>
</body>
</html>`;

const CLUBS_PAGE = `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Клубы</title>
<script>
try {
  var savedTheme = localStorage.getItem("bros-theme");
  document.documentElement.setAttribute("data-theme", savedTheme === "light" ? "light" : "dark");
} catch (e) {}
</script>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@500;600;700&display=swap" rel="stylesheet">
<link rel="stylesheet" href="/theme.css">
<script src="/sidebar.js"></script>
<script src="/club-seen.js"></script>
<script src="/pick-queue.js"></script>
<link rel="stylesheet" href="/activity.css">
<script src="/activity-period.js"></script>
<script src="/activity-view.js"></script>
</head>
<body class="clubs">
<div class="sd-app">
<aside class="sd-side"></aside>
<div class="sd-main">
<header class="sd-top">
  <img id="room-logo" class="room-logo" alt="" width="36" height="36">
  <div class="sd-grow">
    <h1 id="title">Клубы</h1>
    <p class="sub" id="summary">Галочка включает клуб в разбор. Галочка союза включает всё внутри.</p>
  </div>
  <button class="ghost" id="back" type="button">Обзор</button>
  <button type="button" id="theme" aria-label="Переключить тему"><span class="thumb" aria-hidden="true"></span></button>
</header>
<div class="sd-body">
  <div class="sd-tools" id="clubs-tools">
    <div class="sd-tool-row">
      <input id="find" type="search" placeholder="Найти клуб или союз" autocomplete="off">
      <button type="button" class="sd-logbar-btn on" data-view="all">Все</button>
      <button type="button" data-view="picked">Выбранные</button>
      <button type="button" data-view="cash">Есть кэш</button>
      <button type="button" data-view="mtt">Есть МТТ</button>
      <button type="button" data-view="new">Новые</button>
      <label class="sd-auto-toggle"><input type="checkbox" id="auto-add"> Автоматически добавлять новые клубы в парсер</label>
    </div>
    <div class="sd-tool-row sd-bar">
      <div class="sd-stats" id="stats"></div>
      <div class="sd-actions">
        <button class="primary" type="button" id="add-all">Добавить всё в парсер</button>
        <button class="ghost" id="reload" type="button">Обновить</button>
        <button class="ghost" id="report" type="button">Отчёт</button>
        <details class="sd-more" id="more-menu">
          <summary aria-label="Ещё действия">···</summary>
          <div>
            <button type="button" id="all-cash">Все кэш</button>
            <button type="button" id="reset-picks">Сбросить</button>
          </div>
        </details>
      </div>
    </div>
    <p class="sd-undo" id="undo-bar" hidden></p>
    <div class="cols"><span></span><span>Кэш</span><span>МТТ</span></div>
    <span class="save" id="save" role="status"></span>
    <button type="button" id="retry-picks" hidden>Повторить сохранение</button>
  </div>
<main>
  <div id="list"></div>
</main>
<div class="sd-modal" id="add-dialog" hidden>
  <div class="sd-dialog" role="dialog" aria-labelledby="add-title">
    <h2 id="add-title">Добавить всё в парсер</h2>
    <p class="meta">Включатся клубы, у которых выбранный тип ещё не в разборе.</p>
    <label class="sd-checkline"><input type="checkbox" id="add-cash" checked> Кэш</label>
    <label class="sd-checkline"><input type="checkbox" id="add-mtt" checked> МТТ</label>
    <p class="sd-plan" id="add-counts"></p>
    <div class="sd-dialog-actions">
      <button type="button" class="ghost" id="add-cancel">Отмена</button>
      <button type="button" class="primary" id="add-ok">Добавить</button>
    </div>
  </div>
</div>
<dialog class="act-drawer" id="act-drawer" aria-label="Отчёт об активности" hidden></dialog>
</div>
</div>
</div>
<script>
const params = new URLSearchParams(location.search);
const app = params.get("app") || "";
const roomName = params.get("name") || app;
document.title = roomName ? "Клубы · " + roomName : "Клубы";
document.getElementById("title").textContent = roomName || "Клубы";
const roomLogo = document.getElementById("room-logo");
roomLogo.src = "/logos/" + encodeURIComponent(app) + ".png";
roomLogo.addEventListener("error", () => {
  const fallback = document.createElement("span");
  fallback.className = "room-logo fallback";
  fallback.textContent = (roomName || "?").trim().charAt(0).toUpperCase() || "?";
  roomLogo.replaceWith(fallback);
});

const state = { unions: [], picks: {}, query: "", folded: {}, view: "all", seen: {}, autoAdd: false, undo: null };
const listEl = document.getElementById("list");
const summaryEl = document.getElementById("summary");
const saveEl = document.getElementById("save");
const statsEl = document.getElementById("stats");
const addAllButton = document.getElementById("add-all");
const undoBar = document.getElementById("undo-bar");

function pickOf(id) {
  return state.picks[id] || { cash: false, mtt: false };
}

function setPick(id, kind, on) {
  const next = Object.assign({}, pickOf(id));
  next[kind] = on;
  if (!next.cash && !next.mtt) delete state.picks[id];
  else state.picks[id] = next;
}

function withKind(union, kind) {
  return union.clubs.filter((club) => (club[kind] || []).length);
}

function mark(union, kind) {
  const clubs = withKind(union, kind);
  if (!clubs.length) return "empty";
  const on = clubs.filter((club) => pickOf(club.id)[kind]).length;
  if (!on) return "off";
  if (on === clubs.length) return "on";
  return "some";
}

function applyUnion(union, kind, on) {
  for (const club of withKind(union, kind)) setPick(club.id, kind, on);
}

function allClubs() {
  const clubs = [];
  for (const union of state.unions) clubs.push(...union.clubs);
  return clubs;
}

function seenOf(id) {
  return state.seen[id] || null;
}

function clubPasses(club) {
  if (state.view === "picked") return Boolean(pickOf(club.id).cash || pickOf(club.id).mtt);
  if (state.view === "cash") return club.cash.length > 0;
  if (state.view === "mtt") return club.mtt.length > 0;
  if (state.view === "new") return ClubSeen.isNew(seenOf(club.id), Date.now());
  return true;
}

function visible() {
  return ClubSeen.visibleGroups(state.unions, state.query, clubPasses);
}

function filteredClubs() {
  return visible().flatMap((group) => group.clubs);
}

function blocksOf(groups) {
  const blocks = [];
  const supers = new Map();
  for (const group of groups) {
    const superId = group.union.superId || "";
    if (!superId) {
      blocks.push({ type: "union", group });
      continue;
    }
    if (!supers.has(superId)) {
      const block = { type: "super", id: superId, name: group.union.superName || ("Суперсоюз " + superId), groups: [] };
      supers.set(superId, block);
      blocks.push(block);
    }
    supers.get(superId).groups.push(group);
  }
  return blocks;
}

function statChip(label, value) {
  const node = document.createElement("span");
  node.className = "sd-stat";
  const strong = document.createElement("b");
  strong.textContent = value;
  node.appendChild(strong);
  node.appendChild(document.createTextNode(" " + label));
  return node;
}

function paintSummary() {
  const stats = ClubSeen.roomStats(allClubs(), state.picks, state.seen, Date.now());
  statsEl.replaceChildren(
    statChip("Клубы", stats.inParser + "/" + stats.total),
    statChip("Кэш", String(stats.cashTables)),
    statChip("МТТ", String(stats.mttTables)),
    statChip("Аккаунты", String(stats.accounts)),
    statChip("Новые", String(stats.fresh))
  );
  const pending = ClubSeen.pendingCount(filteredClubs(), state.picks);
  const filtered = state.view !== "all" || state.query.trim();
  const addLabel = filtered ? "Добавить найденные" : "Добавить всё в парсер";
  document.getElementById("add-title").textContent = addLabel;
  addAllButton.disabled = pending === 0;
  addAllButton.textContent = pending ? addLabel + " +" + pending : "Нет клубов для добавления";
  Sidebar.setCount(Object.keys(state.picks).length);
}

function dayWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "день";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "дня";
  return "дней";
}

function formatSeen(iso) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "";
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = date.getFullYear();
  return dd + "." + mm + "." + yyyy;
}

function newMarks(parent, clubId) {
  const entry = seenOf(clubId);
  if (!ClubSeen.isNew(entry, Date.now())) return;
  const badge = document.createElement("span");
  badge.className = "sd-new";
  const left = ClubSeen.daysLeft(entry, Date.now());
  badge.textContent = "НОВЫЙ " + formatSeen(entry.firstSeen);
  badge.title = "ещё " + left + " " + dayWord(left);
  parent.appendChild(badge);
  if (entry.auto) {
    const auto = document.createElement("span");
    auto.className = "sd-auto-mark";
    auto.textContent = "авто";
    auto.title = "Клуб включён в парсер автоматически";
    parent.appendChild(auto);
  }
}

function unionWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "союз";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "союза";
  return "союзов";
}

function clubWord(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return "клуб";
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return "клуба";
  return "клубов";
}

function activityButton(scope, id, title, clubs) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "act-btn";
  button.textContent = "Активность";
  button.addEventListener("click", (event) => {
    event.preventDefault();
    event.stopPropagation();
    openActivity({ scope, id, title, clubs });
  });
  return button;
}

function chips(parent, items, extra) {
  const row = document.createElement("span");
  row.className = "chips";
  items.forEach((item, index) => {
    const chip = document.createElement("span");
    chip.className = "chip" + (item.kind ? " " + item.kind : "");
    chip.textContent = item.text;
    row.appendChild(chip);
    if (extra && index === extra.after) row.appendChild(extra.node);
  });
  parent.appendChild(row);
}

function addBox(cell, opts) {
  const input = document.createElement("input");
  input.type = "checkbox";
  input.dataset.scope = opts.scope;
  input.dataset.kind = opts.kind;
  input.dataset.union = opts.unionId || "";
  input.dataset.club = opts.clubId || "";
  input.disabled = opts.disabled;
  input.checked = opts.checked;
  input.indeterminate = Boolean(opts.mixed);
  input.setAttribute("aria-label", opts.label);
  if (opts.disabled) input.title = "Сейчас таких столов нет";
  cell.appendChild(input);
}

function markGroups(groups, kind) {
  const clubs = [];
  const seen = new Set();
  for (const group of groups) {
    for (const club of withKind(group, kind)) {
      if (seen.has(club.id)) continue;
      seen.add(club.id);
      clubs.push(club);
    }
  }
  if (!clubs.length) return "empty";
  const on = clubs.filter((club) => pickOf(club.id)[kind]).length;
  if (!on) return "off";
  if (on === clubs.length) return "on";
  return "some";
}

function unionCard(group) {
  const union = group.union;
  const card = document.createElement("section");
  card.className = "union";
  const key = union.id || "_";
  const folded = !state.query.trim() && Boolean(state.folded[key]);
  if (folded) card.classList.add("folded");
  const head = document.createElement("div");
  head.className = "line";
  const title = document.createElement("div");
  title.className = "name";
  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "fold";
  toggle.setAttribute("aria-expanded", folded ? "false" : "true");
  toggle.title = folded ? "Показать клубы" : "Свернуть клубы";
  const chev = document.createElement("span");
  chev.className = "chev";
  chev.textContent = folded ? "▸" : "▾";
  const strong = document.createElement("b");
  strong.textContent = union.name;
  toggle.appendChild(chev);
  toggle.appendChild(strong);
  toggle.addEventListener("click", () => {
    state.folded[key] = !state.folded[key];
    render();
  });
  title.appendChild(toggle);
  const cashShown = group.clubs.reduce((sum, club) => sum + club.cash.length, 0);
  const mttShown = group.clubs.reduce((sum, club) => sum + club.mtt.length, 0);
  chips(title, [
    { text: group.clubs.length + " " + clubWord(group.clubs.length) },
    { kind: cashShown ? "cash" : "", text: cashShown + " кэш" },
    { kind: mttShown ? "mtt" : "", text: mttShown + " МТТ" },
  ], union.id ? { after: 0, node: activityButton("union", union.id, union.name, group.clubs.length) } : null);
  head.appendChild(title);
  for (const kind of ["cash", "mtt"]) {
    const cell = document.createElement("div");
    cell.className = "tick";
    const mode = mark(group, kind);
    addBox(cell, {
      scope: "union",
      kind,
      unionId: union.id,
      disabled: mode === "empty",
      checked: mode === "on",
      mixed: mode === "some",
      label: (kind === "cash" ? "Кэш" : "МТТ") + ", показанные клубы — " + union.name,
    });
    head.appendChild(cell);
  }
  card.appendChild(head);
  for (const club of group.clubs) {
    const row = document.createElement("div");
    row.className = "line club";
    const pick = pickOf(club.id);
    if (pick.cash || pick.mtt) row.classList.add("picked");
    const name = document.createElement("div");
    name.className = "name";
    const strongName = document.createElement("b");
    strongName.textContent = club.name;
    name.appendChild(strongName);
    if (!union.id) name.appendChild(activityButton("club", club.id, club.name, 1));
    chips(name, [
      { kind: club.cash.length ? "cash" : "", text: club.cash.length + " кэш" },
      { kind: club.mtt.length ? "mtt" : "", text: club.mtt.length + " МТТ" },
    ]);
    newMarks(name, club.id);
    row.appendChild(name);
    for (const kind of ["cash", "mtt"]) {
      const cell = document.createElement("div");
      cell.className = "tick";
      const count = club[kind].length;
      addBox(cell, {
        scope: "club",
        kind,
        unionId: union.id,
        clubId: club.id,
        disabled: !count,
        checked: Boolean(pick[kind]),
        label: (kind === "cash" ? "Кэш" : "МТТ") + ", " + club.name,
      });
      row.appendChild(cell);
    }
    card.appendChild(row);
  }
  return card;
}

function render() {
  paintSummary();
  listEl.replaceChildren();
  const groups = visible();
  if (!state.unions.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "В лобби этой румы столов нет.";
    listEl.appendChild(empty);
    return;
  }
  if (!groups.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Ничего не нашлось.";
    listEl.appendChild(empty);
    return;
  }
  for (const block of blocksOf(groups)) {
    if (block.type !== "super") {
      listEl.appendChild(unionCard(block.group));
      continue;
    }
    const card = document.createElement("section");
    card.className = "super";
    const key = "s:" + block.id;
    const folded = !state.query.trim() && Boolean(state.folded[key]);
    if (folded) card.classList.add("folded");
    const head = document.createElement("div");
    head.className = "line";
    const title = document.createElement("div");
    title.className = "name";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "fold";
    toggle.setAttribute("aria-expanded", folded ? "false" : "true");
    toggle.title = folded ? "Показать союзы" : "Свернуть союзы";
    const chev = document.createElement("span");
    chev.className = "chev";
    chev.textContent = folded ? "▸" : "▾";
    const strong = document.createElement("b");
    strong.textContent = block.name;
    toggle.appendChild(chev);
    toggle.appendChild(strong);
    toggle.addEventListener("click", () => {
      state.folded[key] = !state.folded[key];
      render();
    });
    title.appendChild(toggle);
    const clubs = block.groups.reduce((sum, group) => sum + group.clubs.length, 0);
    const cashShown = block.groups.reduce((sum, group) => sum + group.clubs.reduce((n, club) => n + club.cash.length, 0), 0);
    const mttShown = block.groups.reduce((sum, group) => sum + group.clubs.reduce((n, club) => n + club.mtt.length, 0), 0);
    chips(title, [
      { text: block.groups.length + " " + unionWord(block.groups.length) },
      { text: clubs + " " + clubWord(clubs) },
      { kind: cashShown ? "cash" : "", text: cashShown + " кэш" },
      { kind: mttShown ? "mtt" : "", text: mttShown + " МТТ" },
    ], { after: 1, node: activityButton("super", block.id, block.name, clubs) });
    head.appendChild(title);
    for (const kind of ["cash", "mtt"]) {
      const cell = document.createElement("div");
      cell.className = "tick";
      const mode = markGroups(block.groups, kind);
      addBox(cell, {
        scope: "super",
        kind,
        unionId: block.id,
        disabled: mode === "empty",
        checked: mode === "on",
        mixed: mode === "some",
        label: (kind === "cash" ? "Кэш" : "МТТ") + ", показанные клубы — " + block.name,
      });
      head.appendChild(cell);
    }
    card.appendChild(head);
    for (const group of block.groups) card.appendChild(unionCard(group));
    listEl.appendChild(card);
  }
}

const retryButton = document.getElementById("retry-picks");
const queue = createPickQueue(async (body) => {
  const res = await fetch("/api/picks", {
    method: "POST", headers: { "content-type": "application/json" }, body, keepalive: body.length < 60000,
  });
  return res.json();
}, (stage, text) => {
  retryButton.hidden = stage !== "error";
  saveEl.className = stage === "saved" ? "save ok" : "save";
  saveEl.textContent = text;
});

function scheduleSave() {
  queue.schedule({ app, picks: state.picks });
}

function saveNow() {
  scheduleSave();
  return queue.flush();
}

retryButton.addEventListener("click", queue.flush);
window.addEventListener("beforeunload", (event) => {
  if (!queue.dirty()) return;
  queue.flush();
  event.preventDefault();
  event.returnValue = true;
});
document.addEventListener("visibilitychange", () => {
  if (document.hidden) queue.flush();
});
document.addEventListener("click", async (event) => {
  const link = event.target.closest("a[href]");
  if (!link || link.download || event.ctrlKey || event.metaKey || event.shiftKey || !queue.dirty()) return;
  event.preventDefault();
  if (await queue.flush()) location.href = link.href;
});

listEl.addEventListener("change", (event) => {
  const input = event.target;
  if (!input || input.type !== "checkbox") return;
  if (input.dataset.scope === "super") {
    for (const group of visible()) {
      if (group.union.superId === input.dataset.union) applyUnion(group, input.dataset.kind, input.checked);
    }
  } else if (input.dataset.scope === "union") {
    const group = visible().find((item) => item.union.id === input.dataset.union);
    if (group) applyUnion(group, input.dataset.kind, input.checked);
  } else {
    setPick(input.dataset.club, input.dataset.kind, input.checked);
  }
  state.undo = null;
  paintUndo();
  render();
  scheduleSave();
});

document.getElementById("find").addEventListener("input", (event) => {
  state.query = event.target.value;
  render();
});
document.querySelector(".sd-tools").addEventListener("click", (event) => {
  const button = event.target.closest("[data-view]");
  if (!button) return;
  state.view = button.dataset.view;
  document.querySelectorAll("[data-view]").forEach((node) => node.classList.toggle("on", node === button));
  render();
});
document.getElementById("all-cash").addEventListener("click", () => {
  for (const group of visible()) {
    for (const club of group.clubs) if (club.cash.length) setPick(club.id, "cash", true);
  }
  state.undo = null;
  paintUndo();
  render();
  scheduleSave();
});
document.getElementById("reset-picks").addEventListener("click", () => {
  const button = document.getElementById("reset-picks");
  if (button.dataset.armed !== "1") {
    button.dataset.armed = "1";
    button.textContent = "Точно сбросить";
    setTimeout(() => {
      button.dataset.armed = "";
      button.textContent = "Сбросить";
    }, 2500);
    return;
  }
  button.dataset.armed = "";
  button.textContent = "Сбросить";
  for (const group of visible()) {
    for (const club of group.clubs) delete state.picks[club.id];
  }
  state.undo = null;
  paintUndo();
  render();
  scheduleSave();
});

function paintUndo() {
  undoBar.replaceChildren();
  if (!state.undo) {
    undoBar.hidden = true;
    return;
  }
  undoBar.hidden = false;
  const text = document.createElement("span");
  text.textContent = "Добавлено " + state.undo.count + " " + clubWord(state.undo.count) + ".";
  const button = document.createElement("button");
  button.type = "button";
  button.id = "undo-add";
  button.textContent = "Отменить";
  button.addEventListener("click", () => {
    state.picks = ClubSeen.clonePicks(state.undo.picks);
    state.undo = null;
    paintUndo();
    render();
    saveNow();
  });
  undoBar.appendChild(text);
  undoBar.appendChild(button);
}

function currentPlan() {
  return ClubSeen.addAll(filteredClubs(), state.picks, {
    cash: document.getElementById("add-cash").checked,
    mtt: document.getElementById("add-mtt").checked,
  });
}

function paintPlan() {
  const plan = currentPlan();
  document.getElementById("add-counts").textContent = "+" + plan.clubsAdded + " " + clubWord(plan.clubsAdded) + ", +" + plan.cashTables + " кэш-столов, +" + plan.mttTables + " МТТ, +" + plan.accounts + " аккаунтов";
  document.getElementById("add-ok").disabled = plan.clubsAdded === 0;
}

function openAddDialog() {
  if (addAllButton.disabled) return;
  document.getElementById("add-cash").checked = true;
  document.getElementById("add-mtt").checked = true;
  paintPlan();
  document.getElementById("add-dialog").hidden = false;
}

function closeAddDialog() {
  document.getElementById("add-dialog").hidden = true;
}

document.getElementById("add-all").addEventListener("click", openAddDialog);
document.getElementById("add-cancel").addEventListener("click", closeAddDialog);
document.getElementById("add-dialog").addEventListener("click", (event) => {
  if (event.target.id === "add-dialog") closeAddDialog();
});
document.getElementById("add-cash").addEventListener("change", paintPlan);
document.getElementById("add-mtt").addEventListener("change", paintPlan);
document.getElementById("add-ok").addEventListener("click", () => {
  const plan = currentPlan();
  if (!plan.clubsAdded) return;
  state.undo = { picks: ClubSeen.clonePicks(state.picks), count: plan.clubsAdded };
  state.picks = plan.picks;
  closeAddDialog();
  const menu = document.getElementById("more-menu");
  if (menu) menu.open = false;
  paintUndo();
  render();
  saveNow();
});

document.getElementById("auto-add").addEventListener("change", async (event) => {
  const toggle = event.target;
  toggle.disabled = true;
  try {
    const res = await fetch("/api/club-meta", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ app, autoAdd: toggle.checked }),
    });
    const data = await res.json();
    if (!data.ok) throw new Error(data.error);
    state.autoAdd = data.autoAdd;
  } catch (err) {
    toggle.checked = state.autoAdd;
    summaryEl.textContent = "Не удалось сохранить автодобавление. " + err.message;
  } finally {
    toggle.disabled = false;
  }
});

let loading = false;
async function load(fresh) {
  if (loading) return;
  loading = true;
  const tools = document.getElementById("clubs-tools");
  tools.inert = listEl.inert = true;
  try {
    if (await queue.flush()) {
      Sidebar.loading(true);
      await loadClubs(fresh);
    }
  } catch (err) {
    if (!queue.dirty()) saveEl.textContent = "";
    summaryEl.textContent = "Не удалось загрузить клубы. " + err.message;
  } finally {
    tools.inert = listEl.inert = loading = false;
    Sidebar.loading(false);
  }
}

async function loadClubs(fresh) {
  if (!app) {
    summaryEl.textContent = "Рума не выбрана.";
    return;
  }
  saveEl.textContent = fresh ? "Обновляю…" : "Читаю…";
  const lobbyUrl = "/api/lobby?app=" + encodeURIComponent(app) + (fresh ? "&fresh=1" : "");
  const [lobbyRes, picksRes] = await Promise.all([
    fetch(lobbyUrl),
    fetch("/api/picks?app=" + encodeURIComponent(app)),
  ]);
  const lobby = await lobbyRes.json();
  const picks = await picksRes.json();
  saveEl.textContent = "";
  if (!lobby.ok) {
    summaryEl.textContent = lobby.error || "Лобби не прочиталось";
    return;
  }
  if (!picks.ok) throw new Error(picks.error || "Не удалось прочитать выбор");
  const unions = lobby.unions || [];
  const ids = unions.flatMap((union) => union.clubs.map((club) => club.id));
  const metaRes = await fetch("/api/club-meta", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(lobby.stale ? { app } : { app, ids }),
  });
  const meta = await metaRes.json();
  if (!meta.ok) throw new Error(meta.error || "Не удалось прочитать настройки");
  state.unions = unions;
  state.picks = picks.picks || {};
  state.undo = null;
  paintUndo();
  const stamp = new Date(lobby.scannedAt).toLocaleString("ru-RU");
  summaryEl.textContent = (lobby.stale ? "Обновление не удалось. " + lobby.error + " Последний снимок " : "Снимок ") + stamp;
  state.seen = meta.clubs || {};
  state.autoAdd = Boolean(meta && meta.autoAdd);
  document.getElementById("auto-add").checked = state.autoAdd;
  const freshIds = (meta && meta.fresh) || [];
  if (!lobby.stale && state.autoAdd && freshIds.length) {
    const added = ClubSeen.applyAuto(state.picks, allClubs(), freshIds, true);
    if (added.clubsAdded) {
      state.picks = added.picks;
      if (!await saveNow()) { render(); return; }
      const marked = await fetch("/api/club-meta", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ app, markAuto: added.addedIds }),
      });
      const after = await marked.json();
      if (after && after.clubs) state.seen = after.clubs;
    }
  }
  render();
}

document.getElementById("back").addEventListener("click", () => Sidebar.go("overview"));
document.getElementById("reload").addEventListener("click", () => load(true));
document.getElementById("report").addEventListener("click", async () => {
  if (!await queue.flush()) return;
  const seen = new Set();
  let clubs = 0;
  for (const union of state.unions) {
    for (const club of union.clubs) {
      if (seen.has(club.id)) continue;
      seen.add(club.id);
      clubs += 1;
    }
  }
  openActivity({ scope: "room", id: app, title: roomName || "Рум", clubs });
});

const reportDialog = document.getElementById("act-drawer");
let disposeActivity;
let activityRequest = 0;
function closeActivity() {
  reportDialog.close();
}
reportDialog.addEventListener("close", () => {
  if (reportDialog.open) return; // A queued close event can arrive after reopening.
  activityRequest++;
  if (disposeActivity) disposeActivity();
  disposeActivity = null;
  reportDialog.hidden = true;
  reportDialog.replaceChildren();
});

async function openActivity(target, previous) {
  const request = ++activityRequest;
  if (disposeActivity) disposeActivity();
  disposeActivity = null;
  reportDialog.hidden = false;
  reportDialog.innerHTML = '<div class="ar"><div class="ar-wrap"><div class="ar-head"><p role="status">Собираю отчёт…</p><button type="button">Закрыть</button></div></div></div>';
  reportDialog.querySelector("button").onclick = closeActivity;
  if (!reportDialog.open) reportDialog.showModal();
  const query = new URLSearchParams({ app, scope: target.scope, id: target.id || "", title: target.title || "Активность" });
  try {
    const res = await fetch("/api/activity?" + query, { signal: AbortSignal.timeout(15000) });
    const view = await res.json();
    if (request !== activityRequest || !reportDialog.open) return;
    if (!res.ok || !view.ok) throw new Error(view.error || "Нет данных");
    const room = ${sideRooms}.find((item) => item.app === app);
    disposeActivity = ActivityView.mount(reportDialog, view, {
      title: target.title || "Активность", logo: room && room.logo,
      subtitle: (target.scope === "room" ? "Вся рума" : roomName) + (target.clubs ? " · " + target.clubs + " " + clubWord(target.clubs) : ""),
      state: previous, close: closeActivity, reload: (state) => openActivity(target, state),
      legacy: "/report?" + new URLSearchParams({ app, name:roomName }),
      exportUrl: "/api/activity/export?" + query,
    });
    reportDialog.querySelector('[data-act="close"]').focus({preventScroll:true});
  } catch (err) {
    if (request !== activityRequest || !reportDialog.open) return;
    reportDialog.innerHTML = '<div class="ar"><div class="ar-wrap"><div class="ar-head"><p role="alert"></p><button type="button">Повторить</button><button type="button">Закрыть</button></div></div></div>';
    reportDialog.querySelector("p").textContent = "Не удалось открыть отчёт. " + err.message;
    const buttons = reportDialog.querySelectorAll("button");
    buttons[0].onclick = () => openActivity(target, previous);
    buttons[1].onclick = closeActivity;
  }
}

const themeButton = document.getElementById("theme");
function paintTheme() {
  const dark = document.documentElement.dataset.theme !== "light";
  themeButton.setAttribute("aria-label", dark ? "Включить светлую тему" : "Включить тёмную тему");
  themeButton.setAttribute("aria-pressed", dark ? "true" : "false");
}
themeButton.addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  document.documentElement.dataset.theme = next;
  localStorage.setItem("bros-theme", next);
  paintTheme();
});
paintTheme();
Sidebar.mount({ rooms: ${sideRooms}, app, flush: queue.flush });
load(false).then(() => {
  if (params.get("activity") === "1") {
    params.delete("activity");
    history.replaceState(null, "", "/clubs?" + params);
    document.getElementById("report").click();
  }
});
</script>
</body>
</html>`;

const lobbyCache = new Map();

function readPicks() {
  return readObject(PICKS_PATH, {});
}

function writePicks(all) {
  writeAtomic(PICKS_PATH, JSON.stringify(all, null, 2));
}

function readSeen() {
  const store = readObject(SEEN_PATH, { rooms: {} });
  if (!store.rooms || typeof store.rooms !== "object" || Array.isArray(store.rooms)) throw new Error("Повреждён club-seen.json");
  return store;
}

function writeSeen(store) {
  writeAtomic(SEEN_PATH, JSON.stringify(store, null, 2));
}

function publicSeen(room) {
  const clubs = {};
  for (const [id, entry] of Object.entries(room.clubs || {})) {
    if (!entry || typeof entry !== "object") continue;
    clubs[id] = { firstSeen: String(entry.firstSeen || ""), auto: Boolean(entry.auto) };
  }
  return clubs;
}

function applyClubMeta(body) {
  const app = String(body.app || "").trim();
  if (!app) return { ok: false, error: "Не указана рума" };
  const store = readSeen();
  const room = clubSeen.ensureRoom(store, app);
  let fresh = [];
  if (Array.isArray(body.ids)) {
    fresh = clubSeen.observeClubs(store, app, body.ids, Date.now()).fresh;
  }
  if (typeof body.autoAdd === "boolean") room.autoAdd = body.autoAdd;
  if (Array.isArray(body.markAuto)) clubSeen.markAuto(store, app, body.markAuto);
  writeSeen(store);
  return { ok: true, autoAdd: Boolean(room.autoAdd), fresh, clubs: publicSeen(room) };
}

function cleanPicks(picks) {
  const out = {};
  if (!picks || typeof picks !== "object") return out;
  for (const [id, value] of Object.entries(picks)) {
    const clubId = String(id || "").trim();
    if (!clubId || !value || typeof value !== "object") continue;
    const cash = Boolean(value.cash);
    const mtt = Boolean(value.mtt);
    if (cash || mtt) out[clubId] = { cash, mtt };
  }
  return out;
}

function kindsText(item) {
  if (item.cash && item.mtt) return "кэш и MTT";
  if (item.cash) return "кэш";
  return "MTT";
}

function parsingSnapshot(access) {
  if (!(access.login && access.password)) return [];
  const all = readPicks();
  const parsing = [];
  for (const room of ROOMS) {
    const picks = cleanPicks(all[room.app]);
    const hit = lobbyCache.get(room.app);
    if (!hit || !hit.data) {
      if (hit && hit.error) parsing.push({ app: room.app, stale: true, items: [] });
      continue;
    }
    const items = parsingTargets(hit.data.unions || [], picks).map((item) => ({
      name: item.name,
      kinds: kindsText(item),
    }));
    parsing.push({
      stats: clubSeen.roomStats(hit.data.unions.flatMap((u) => u.clubs), picks, {}, Date.now()),
      scannedAt: hit.at,
      stale: Boolean(hit.error),
      app: room.app,
      room: room.name,
      all: items.length > 0 && parsesAll(hit.data.unions || [], picks),
      items,
    });
  }
  return parsing;
}

let warming = null;

function warmLobbies(access) {
  if (!(access.login && access.password) || warming) return;
  const all = readPicks();
  warming = (async () => {
    for (const room of ROOMS) {
      if (!Object.keys(cleanPicks(all[room.app])).length) continue;
      try {
        await lobbyFor(access, room.app, false);
      } catch {
        // A room that does not answer must not drop the saved login.
      }
    }
  })().finally(() => {
    warming = null;
  });
}

function stateWithParsing(access, rooms, error) {
  const state = publicState(access, rooms, error);
  state.parsing = rooms.length ? parsingSnapshot(access) : [];
  if (rooms.length && !lobbyCache.size) warmLobbies(access);
  return state;
}

const scans = new Map();
function clearLobbies() {
  lobbyCache.clear();
  scans.clear();
}

function reportLink(app, name) {
  return "/clubs?" + new URLSearchParams({ app, name }).toString();
}

function refreshRoom(access, app, notify = true) {
  if (scans.has(app)) return scans.get(app);
  const room = roomByApp(app);
  if (!room) return Promise.resolve({ ok: false, error: "Такой румы нет" });
  const task = (async () => {
    const back = reportLink(app, room.name);
    const loaded = await fetchTables(access.login, access.password, app);
    if (scans.get(app) !== task) return { ok: false, error: "Вход изменился" };
    const picks = cleanPicks(readPicks()[app]);
    if (!loaded.ok) {
      const previous = lobbyCache.get(app);
      if (previous) previous.error = loaded.error;
      else lobbyCache.set(app, { at: 0, error: loaded.error });
      publish(app, room.name, back, picks, "Лобби недоступно. Показан последний сохранённый снимок.");
      return loaded;
    }
    const at = Date.now();
    if (app === "xpoker") loaded.tables = xpokerMTT.lobby(loaded.tables, at);
    const data = { ok: true, app, room: room.name, ...groupLobby(loaded.tables) };
    captureTables(app, room.name, loaded.tables, picks, back);
    activity.noteActivity(app, app === "xpoker" ? loaded.tables.filter(t => t.gameType !== "MTT") : loaded.tables, at);
    lobbyCache.set(app, { at, data });
    if (notify && app === "pokerbros") applySnapshot(loaded.tables, picks).catch((err) => console.error("[alerts]", err.message));
    return loaded;
  })().finally(() => {
    if (scans.get(app) === task) scans.delete(app);
  });
  scans.set(app, task);
  return task;
}

async function lobbyFor(access, app, fresh) {
  let hit = lobbyCache.get(app);
  let error = "";
  if (fresh || !hit || hit.error || Date.now() - hit.at >= 60000) {
    try {
      const loaded = await refreshRoom(access, app);
      if (!loaded.ok) error = loaded.error || "Лобби не прочиталось";
    } catch (err) {
      error = err.message;
    }
    hit = lobbyCache.get(app);
    if (hit && error) hit.error = error;
  }
  if (!hit || !hit.data) return { ok: false, error, unions: [] };
  return { ...hit.data, scannedAt: hit.at, stale: Boolean(hit.error), error: hit.error || "" };
}

const managed = process.env.GRABBER_RUNNER === "1" && !!process.send;
const instanceId = require("node:crypto").randomUUID();
let updateState = {enabled:false,busy:false};
if (managed) {
  process.on("disconnect",()=>process.exit(0));
  process.on("message",msg=>{ if(msg?.updateState)updateState=msg.updateState; });
}

async function handle(req, res) {
  const url = new URL(req.url, "http://127.0.0.1");
  if (url.pathname === "/api/update") {
    const host=req.headers.host;
    if (!["127.0.0.1:"+PORT,"localhost:"+PORT].includes(host)) return sendJson(res,403,{ok:false});
    if(req.method==="GET") return sendJson(res,200,{...updateState,instanceId});
    if(req.method!=="POST" || req.headers.origin!=="http://"+host || req.headers["x-grabber-action"]!=="local")
      return sendJson(res,403,{ok:false});
    const action=url.searchParams.get("action");
    if(!managed || !updateState.enabled || updateState.busy ||
       !(action==="update" || (action==="rollback" && updateState.rollback))) return sendJson(res,409,{ok:false});
    updateState={...updateState,busy:true,message:"Подготовка…"};
    sendJson(res,202,{ok:true,instanceId});
    process.send(action);
    return;
  }
  if (req.method === "GET" && ["/theme.css", "/activity.css"].includes(url.pathname)) {
    const file = path.join(ROOT, url.pathname.slice(1));
    if (!fs.existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Нет темы");
      return;
    }
    res.writeHead(200, { "content-type": "text/css; charset=utf-8", "cache-control": "no-store" });
    res.end(fs.readFileSync(file));
    return;
  }
  if (req.method === "GET" && ["/update-ui.js", "/club-seen.js", "/pick-queue.js", "/sidebar.js", "/activity-period.js"].includes(url.pathname)) {
    const file = path.join(ROOT, url.pathname.slice(1));
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(fs.readFileSync(file));
    return;
  }
  if (req.method === "GET" && url.pathname === "/activity-view.js") {
    res.writeHead(200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-store" });
    res.end(fs.readFileSync(path.join(ROOT, "activity-view.js")));
    return;
  }
  if (req.method === "GET" && url.pathname.startsWith("/logos/")) {
    const name = path.basename(url.pathname);
    const file = path.join(ROOT, "logos", name);
    const type = name.endsWith(".png") ? "image/png" : name.endsWith(".svg") ? "image/svg+xml" : "";
    if (!type || !fs.existsSync(file)) {
      res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      res.end("Нет такого знака");
      return;
    }
    res.writeHead(200, { "content-type": type, "cache-control": "no-store" });
    res.end(fs.readFileSync(file));
    return;
  }
  if (req.method === "GET" && url.pathname === "/report") {
    const access = readAccess();
    const app = String(url.searchParams.get("app") || access.room || "").trim();
    const room = roomByApp(app);
    const name = String(url.searchParams.get("name") || (room && room.name) || app || "Отчёт");
    const back = "/clubs?" + new URLSearchParams({ app, name }).toString();
    if (!room) {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(renderReport({ unions: [], note: "Такой румы нет.", empty: "Вернись и выбери руму." }, { room: "Нет такой румы", back: "/" }));
      return;
    }
    let html;
    if (access.login && access.password) {
      await refreshRoom(access, app, false);
      html = fs.readFileSync(pagePath(app), "utf8");
    } else {
      html = publish(app, name, back, cleanPicks(readPicks()[app]), "Нет подключения. Сохранённый снимок.");
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(html);
    return;
  }
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/clubs")) {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(url.pathname === "/clubs" ? CLUBS_PAGE : PAGE);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/sidebar") {
    const access = readAccess();
    const connected = Boolean(access.login && access.password);
    const picks = readPicks();
    const rooms = {};
    for (const { app } of ROOMS) {
      const hit = lobbyCache.get(app);
      rooms[app] = {
        count: Object.keys(cleanPicks(picks[app])).length,
        busy: scans.has(app),
        scannedAt: hit?.at || 0,
        stale: Boolean(hit?.error),
      };
    }
    sendJson(res, 200, { ok: true, rooms, connected, selected: access.room,
      sheets: sidebarSheets() });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/state") {
    const access = readAccess();
    const rooms = access.login && access.password ? ROOMS : [];
    sendJson(res, 200, await stateWithParsing(access, rooms, ""));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/access") {
    const body = await readBody(req);
    const previous = readAccess();
    const access = {
      url: previous.url,
      login: String(body.login || "").trim(),
      password: String(body.password || ""),
      cookie: previous.cookie,
      room: previous.room,
    };
    const checked = await checkLogin(access.login, access.password);
    if (!checked.ok) {
      sendJson(res, 200, publicState({ ...access, password: "" }, [], checked.error));
      return;
    }
    const selected = roomByApp(access.room) ? access.room : ROOMS[0].app;
    clearLobbies();
    writeAccess({ ...access, room: selected, rooms: ROOMS });
    sendJson(res, 200, await stateWithParsing({ ...access, room: selected }, ROOMS, ""));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/room") {
    const access = readAccess();
    const body = await readBody(req);
    const room = String(body.room || "").trim();
    if (!roomByApp(room)) {
      sendJson(res, 200, publicState(access, ROOMS, "Такой румы нет"));
      return;
    }
    const saved = writeAccess({ ...access, room, rooms: ROOMS });
    sendJson(res, 200, publicState(saved, ROOMS, ""));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/lobby") {
    const access = readAccess();
    const app = String(url.searchParams.get("app") || access.room || "").trim();
    if (!app) {
      sendJson(res, 200, { ok: false, error: "Сначала выбери руму" });
      return;
    }
    if (!(access.login && access.password)) {
      sendJson(res, 200, { ok: false, error: "Нет входа в HammerFell" });
      return;
    }
    const data = await lobbyFor(access, app, url.searchParams.get("fresh") === "1");
    sendJson(res, 200, data);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/export") {
    fs.mkdirSync(EXPORT_DIR, { recursive: true });
    spawn("explorer.exe", [EXPORT_DIR], { detached: true, stdio: "ignore" }).unref();
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/landing") {
    sendJson(res, 200, await landingView(url.searchParams.get("pid"), url.searchParams.get("sheet")));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/landing/scan") {
    const access = readAccess();
    if (!(access.login && access.password)) {
      sendJson(res, 200, { ok: false, error: "Нет входа в HammerFell" });
      return;
    }
    const busy = Boolean(collectReports.busy);
    const ran = await collectReports();
    sendJson(res, 200, ran ? { ok: true } : { ok: false, error: busy ? "Скан уже идёт" : "Не все румы ответили. Проверьте сводку." });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/landing") {
    const body = await readBody(req);
    const view = await connectLanding(body);
    if (view.ok) collectReports().catch((err) => console.error("[scan]", err.message));
    sendJson(res, 200, view);
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/alerts") {
    sendJson(res, 200, publicView());
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/alerts/test") {
    const body = await readBody(req);
    sendJson(res, 200, await sendTest(String(body.kind || "")));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/alerts") {
    const body = await readBody(req);
    const patch = {};
    if (body.alertPlayers != null) patch.alertPlayers = body.alertPlayers;
    if (body.cashOn != null) patch.cashOn = body.cashOn;
    if (body.mttOn != null) patch.mttOn = body.mttOn;
    sendJson(res, 200, await updateSettings(patch));
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/picks") {
    const app = String(url.searchParams.get("app") || "").trim();
    const all = readPicks();
    sendJson(res, 200, { ok: true, app, picks: cleanPicks(all[app]) });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/picks") {
    const body = await readBody(req);
    const app = String(body.app || "").trim();
    if (!app) {
      sendJson(res, 200, { ok: false, error: "Не указана рума" });
      return;
    }
    const room = roomByApp(app);
    if (!room || !body.picks || typeof body.picks !== "object" || Array.isArray(body.picks)) {
      return sendJson(res, 400, { ok: false, error: "Некорректный выбор клубов" });
    }
    const all = readPicks();
    all[app] = cleanPicks(body.picks);
    writePicks(all);
    let warning = "";
    try {
      publish(app, room.name, reportLink(app, room.name), all[app],
        "Выбор обновлён. Новые клубы появятся после следующего успешного снимка.");
    } catch (err) {
      warning = "Выбор сохранён. Не удалось обновить HTML: " + err.message;
    }
    sendJson(res, 200, { ok: true, warning });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/xpoker-source") {
    const local = ["127.0.0.1", "localhost"].map(host => host + ":" + PORT);
    if (!local.includes(req.headers.host) || req.headers.origin !== "http://" + req.headers.host ||
        !req.headers["content-type"]?.startsWith("application/json")) {
      sendJson(res,403,{ok:false,error:"Откройте отчёт на локальном сервере"});
      return;
    }
    const body = await readBody(req);
    xpokerMTT.configure(body.source);
    lobbyCache.delete("xpoker");
    sendJson(res,200,{ok:true});
    return;
  }
  if (req.method === "GET" && (url.pathname === "/api/activity" || url.pathname === "/api/activity/export")) {
    const app = String(url.searchParams.get("app") || "").trim();
    const scope = String(url.searchParams.get("scope") || "room");
    const id = String(url.searchParams.get("id") || "");
    const view = activity.readShared({ app, scope, id, now: Date.now() });
    if (app === "xpoker" && view.ok) xpokerMTT.attach(view,scope,id);
    view.stale = Boolean(lobbyCache.get(app)?.error);
    if (url.pathname === "/api/activity/export") {
      const title = String(url.searchParams.get("title") || "Активность");
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-disposition": "attachment; filename=activity.html",
        "cache-control": "no-store",
      });
      res.end(activity.renderExportHtml(view.ok ? view : { asOf: Date.now(), history: [] }, title, { start: url.searchParams.get("start"), range: url.searchParams.get("range") }));
      return;
    }
    sendJson(res, 200, view);
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/club-meta") {
    const body = await readBody(req);
    sendJson(res, 200, applyClubMeta(body));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/open-clubs") {
    const body = await readBody(req);
    const app = String(body.app || "").trim();
    if (!app) {
      sendJson(res, 200, { ok: false, error: "Не указана рума" });
      return;
    }
    await openClubsWindow(app);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/oauth") {
    const body = await readBody(req);
    const origin = grafanaOrigin(body.url || DEFAULT_URL);
    await openGrafanaOnce(origin);
    sendJson(res, 200, { ok: true });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/oauth/status") {
    const previous = readAccess();
    const cookie = await browserGrafanaCookie();
    if (!cookie) {
      sendJson(res, 200, publicState(previous, [], ""));
      return;
    }
    const access = {
      url: previous.url || DEFAULT_URL,
      login: previous.login,
      password: "",
      cookie,
      room: previous.room,
    };
    const who = await request(grafanaOrigin(access.url), "GET", "/api/user", { cookie });
    if (who.status !== 200 || !who.json) {
      sendJson(res, 200, publicState({ ...access, cookie: "" }, [], ""));
      return;
    }
    access.login = String(who.json.login || who.json.email || "");
    const loaded = await roomsFor(access);
    if (!loaded.ok) {
      sendJson(res, 200, publicState(access, [], loaded.error));
      return;
    }
    const selected = access.room && loaded.rooms.some((room) => room.app === access.room)
      ? access.room
      : loaded.rooms[0].app;
    writeAccess({ ...access, room: selected, rooms: loaded.rooms });
    sendJson(res, 200, publicState({ ...access, room: selected, rooms: loaded.rooms }, loaded.rooms, ""));
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/logout") {
    const access = readAccess();
    roomCache = [];
    clearLobbies();
    writeAccess({ url: access.url || "", login: "", password: "", cookie: access.cookie, room: "", rooms: [] });
    sendJson(res, 200, publicState({ url: access.url || "", login: "", password: "", cookie: "", room: "" }, [], ""));
    return;
  }
  res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
  res.end("Нет такой страницы");
}

function debugGet(requestPath, port = DEBUG_PORT) {
  return new Promise((resolve, reject) => {
    const req = http.get(`http://127.0.0.1:${port}${requestPath}`, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        } catch (err) {
          reject(err);
        }
      });
    });
    req.setTimeout(2000, () => req.destroy(new Error("Нет окна входа")));
    req.on("error", reject);
  });
}

function cdp(wsUrl, method, params) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error("Окно входа не ответило"));
    }, 4000);
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("Окно входа не ответило"));
    };
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method, params: params || {} }));
    ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (message.error) reject(new Error(message.error.message || "Окно входа не ответило"));
      else resolve(message.result || {});
    };
  });
}

async function browserGrafanaCookie() {
  let version;
  try {
    version = await debugGet("/json/version");
  } catch {
    return "";
  }
  if (!version.webSocketDebuggerUrl) return "";
  const result = await cdp(version.webSocketDebuggerUrl, "Storage.getCookies");
  const cookies = (result.cookies || []).filter((cookie) =>
    /grafana-shell\.sp\.aishells\.com/i.test(String(cookie.domain || ""))
    && (cookie.name === "grafana_session" || cookie.name === "grafana_session_expiry")
  );
  if (!cookies.some((cookie) => cookie.name === "grafana_session")) return "";
  return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
}

async function openClubsWindow(app) {
  const room = knownRooms(readAccess()).find((item) => item.app === app);
  const name = room ? room.name : app;
  const url = `http://127.0.0.1:${PORT}/clubs?app=${encodeURIComponent(app)}&name=${encodeURIComponent(name)}`;
  let version = null;
  try {
    version = await debugGet("/json/version", CLUBS_PORT);
  } catch {
    version = null;
  }
  if (!version) {
    const edge = edgeExecutable();
    if (!edge) throw new Error("Не найден Microsoft Edge");
    const profile = path.join(OUT_DIR, "clubs-window");
    fs.mkdirSync(profile, { recursive: true });
    const child = spawn(edge, [
      `--remote-debugging-port=${CLUBS_PORT}`,
      "--remote-allow-origins=*",
      `--user-data-dir=${profile}`,
      `--app=${url}`,
      "--window-size=1100,860",
      "--disable-extensions",
      "--disable-sync",
      "--no-first-run",
      "--no-default-browser-check",
    ], { detached: true, stdio: "ignore", windowsHide: false });
    child.unref();
    return;
  }
  const list = await debugGet("/json/list", CLUBS_PORT);
  const page = (Array.isArray(list) ? list : []).find((item) => item.type === "page" && item.webSocketDebuggerUrl);
  if (page) await cdp(page.webSocketDebuggerUrl, "Page.navigate", { url });
  else await cdp(version.webSocketDebuggerUrl, "Target.createTarget", { url });
}

function edgeExecutable() {
  const roots = [
    process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)",
    process.env.ProgramFiles || "C:\\Program Files",
    process.env.LOCALAPPDATA || "",
  ];
  for (const root of roots) {
    if (!root) continue;
    const file = path.join(root, "Microsoft", "Edge", "Application", "msedge.exe");
    if (fs.existsSync(file)) return file;
  }
  return "";
}

function profileEdgeRunning(marker) {
  const script = `if (Get-CimInstance Win32_Process -Filter \"Name = 'msedge.exe'\" | Where-Object { $_.CommandLine -like '*${marker}*' }) { exit 0 } else { exit 1 }`;
  try {
    execFileSync("powershell", ["-NoProfile", "-Command", script], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function openAppWindow(url) {
  const edge = edgeExecutable();
  if (edge) {
    const profile = path.join(OUT_DIR, "room-window");
    fs.mkdirSync(profile, { recursive: true });
    const child = spawn(edge, [
      `--app=${url}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-sync",
    ], { detached: true, stdio: "ignore", windowsHide: true });
    child.unref();
    return;
  }
  const child = spawn("cmd.exe", ["/d", "/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}

async function keepSessionWarm() {
  const access = readAccess();
  if (!access.cookie) return;
  const res = await request(grafanaOrigin(access.url), "GET", "/api/user", {
    cookie: access.cookie,
    timeout: 15000,
  });
  noteSession(res);
  if (res.status === 200) {
    cookieOkUntil = Date.now() + 60 * 1000;
    return;
  }
  if (res.status === 401 || res.status === 403) {
    cookieOkUntil = 0;
    await ensureGrafanaSession();
  }
}

async function scanBrosAlerts() {
  const access = readAccess();
  if (!(access.login && access.password)) return;
  if (scans.has("pokerbros")) return;
  const loaded = await fetchTables(access.login, access.password, "pokerbros");
  if (!loaded.ok) return;
  await applySnapshot(loaded.tables, cleanPicks(readPicks().pokerbros));
}

async function collectReports() {
  if (collectReports.busy) {
    collectReports.again = true;
    return false;
  }
  collectReports.busy = true;
  try {
    let done = false;
    do {
      collectReports.again = false;
      done = await scanRooms();
    } while (collectReports.again);
    return done;
  } finally {
    collectReports.busy = false;
  }
}

async function scanRooms() {
  const access = readAccess();
  if (!(access.login && access.password)) return false;
  const byRoom = {};
  for (const room of ROOMS) {
    try {
      const loaded = await refreshRoom(access, room.app);
      byRoom[room.app] = loaded.ok ? loaded.tables : null;
      if (!loaded.ok) console.warn("[scan]", room.name, loaded.error);
    } catch (err) {
      console.error("[scan]", room.name, err.message);
      byRoom[room.app] = null;
    }
  }
  await updateMatchedClubs(byRoom);
  return Object.values(byRoom).every(Array.isArray);
}

function listen() {
  try {
    activity.bind(path.join(OUT_DIR, "activity.sqlite"));
  } catch (err) {
    console.error("[activity] " + (err && err.message ? err.message : String(err)));
    if(managed) throw err;
  }
  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: err.message || "Ошибка" });
    });
  });
  server.on("error", (err) => {
    if (err.code !== "EADDRINUSE") throw err;
    console.log("Приложение уже запущено.");
    process.exit(0);
  });
  if(managed) process.on("message",msg=>{
    if(msg!=="grabber-stop")return;
    server.close(async()=>{
      await xpokerMTT.stop();
      activity.shutdown();
      process.exit(0);
    });
  });
  server.listen(PORT, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${PORT}/`;
    console.log(`[admin] ${url}`);
    try { xpokerMTT.init(); } catch (err) { console.error("[Xpoker MTT]",err.message); }
    startLoops();
    if(managed) setTimeout(()=>process.send("grabber-ready-v1"),500);
    setTimeout(() => { collectReports().catch((err) => console.error("[scan]", err.message)); }, 20000);
    setInterval(() => { collectReports().catch((err) => console.error("[scan]", err.message)); }, 9 * 60 * 1000);
    setTimeout(() => { scanBrosAlerts().catch((err) => console.error("[alerts]", err.message)); }, 25000);
    setInterval(() => { scanBrosAlerts().catch((err) => console.error("[alerts]", err.message)); }, 5 * 60 * 1000);
  });
}

function main() {
  assertSheetReady().then(() => listen()).catch((err) => {
    const message = err && err.message ? err.message : String(err);
    console.error(message);
    console.error("Таблица не подключена. Приложение открыто без сверки аккаунтов.");
    pauseSheetSync(message, "off");
    listen();
  });
}

module.exports = { appFromDashboard, grafanaOrigin, handle };

if (require.main === module) main();
