"use strict";

const crypto = require("crypto");
const fs = require("fs");
const { writeAtomic } = require("./state-files");
const https = require("https");
const path = require("path");

const { ROOMS, roomByApp } = require("./seating");

const ROOT = __dirname;
const KEY_PATH = path.join(ROOT, "key.json");
const CONFIG_PATH = path.join(ROOT, "sheet.config.json");
// Сколько ждать, пока включённый аккаунт появится за целевым столом. Для короткой проверки поставь, например, 20 * 1000.
const SEAT_WAIT_MS = 9 * 60 * 1000;
const SEAT_POLL_MS = 10 * 1000;
const sheetLog = [];
const sheetLogs = new Map();
const sheetProblems = new Map();
let knownAccounts = [];
let sheetPaused = false;
let sheetState = "off";
let lastSheetError = "";

function logTime(date = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${p(date.getDate())}.${p(date.getMonth() + 1)} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

function sheetBucket(sheetId) {
  const key = String(sheetId || "");
  if (!sheetLogs.has(key)) sheetLogs.set(key, []);
  return sheetLogs.get(key);
}

function sheetLines(sheetId) {
  return (sheetLogs.get(String(sheetId || "")) || []).slice();
}

function note(line, sheetId, level) {
  const text = `${logTime()} ${String(line || "")}`;
  if (level === "error") console.error(text);
  else console.log(text);
  const bucket = sheetId ? sheetBucket(sheetId) : sheetLog;
  bucket.push(text);
  if (bucket.length > 400) bucket.shift();
}

function pauseSheetSync(message, state) {
  sheetPaused = true;
  sheetState = state || "off";
  if (message) {
    lastSheetError = String(message);
    note(`[sheet] ${lastSheetError}`);
  }
}

function norm(value) {
  return String(value || "").replace(/\s+/g, " ").trim().toLowerCase();
}

function placeId(value) {
  const id = String(value == null ? "" : value).trim();
  if (!id || id === "0" || id.toLowerCase() === "null") return "";
  return id;
}

function sheetPlaces(value) {
  const places = [];
  const re = /ac\s*=\s*(\d+)\s*-\s*(\d+)/gi;
  const text = String(value || "");
  let match;
  while ((match = re.exec(text))) {
    places.push({
      union: match[1] === "0" ? "" : match[1],
      club: match[2] === "0" ? "" : match[2],
    });
  }
  if (places.length) return places;
  const plain = norm(value).replace(/^клуб\s*/, "").replace(/^союз\s*/, "");
  if (!plain || plain === "0") return [];
  return [{ union: "", club: plain }];
}

function clubIds(value) {
  return [...new Set(sheetPlaces(value).map((place) => place.club).filter(Boolean))];
}

function clubKey(value) {
  return placeId(value) || clubIds(value)[0] || "";
}

function gameTokens(value) {
  return String(value || "").toUpperCase().split(/[^A-Z0-9]+/).filter(Boolean);
}

function argValue(name) {
  const prefix = `--${name}=`;
  const hit = process.argv.slice(2).find((item) => item.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : "";
}

function sheetIdentity(url, tab) {
  const id = spreadsheetIdFromUrl(url);
  return `${id || String(url || "").trim()}::${String(tab || "").trim()}`;
}

function roomApp(value) {
  const room = roomByApp(String(value || "").trim());
  return room ? room.app : "";
}

function roomTitle(app) {
  const room = roomByApp(app);
  return room ? room.name : "";
}

function ignoreRow(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n) || n < 1 || n > 1000000) return 0;
  return n;
}

function ignoreSpec(value) {
  const raw = String(value || "").replace(/[–—]/g, "-").trim();
  if (!raw) return "";
  const pieces = raw.includes(",") || raw.includes(";") ? raw.split(/[,;]+/) : [raw];
  const ranges = [];
  for (const piece of pieces) {
    const nums = String(piece).match(/\d+/g) || [];
    if (!nums.length || nums.length > 2) continue;
    let from = ignoreRow(nums[0]);
    let to = nums.length === 2 ? ignoreRow(nums[1]) : from;
    if (!from || !to) continue;
    if (from > to) {
      const swap = from;
      from = to;
      to = swap;
    }
    ranges.push(from === to ? String(from) : `${from}-${to}`);
  }
  return ranges.join(", ");
}

function rowIgnored(spec, row) {
  const text = ignoreSpec(spec);
  if (!text) return false;
  const n = Number(row);
  if (!Number.isFinite(n)) return false;
  return text.split(", ").some((part) => {
    const [from, to] = part.split("-");
    const end = to == null ? Number(from) : Number(to);
    return n >= Number(from) && n <= end;
  });
}

function sheetSettings(item, defaults) {
  const fallbackNlh = defaults && defaults.nlhBots != null ? defaults.nlhBots : 1;
  const fallbackPlo = defaults && defaults.ploBots != null ? defaults.ploBots : 1;
  const fallbackDry = Boolean(defaults && defaults.dryRun === true);
  return {
    nlhBots: clampBots(item && item.nlhBots != null ? item.nlhBots : fallbackNlh),
    ploBots: clampBots(item && item.ploBots != null ? item.ploBots : fallbackPlo),
    dryRun: item && typeof item.dryRun === "boolean" ? item.dryRun : fallbackDry,
    ignore: ignoreSpec(item && item.ignore),
    msp: clampMsp(item && item.msp != null ? item.msp : (defaults && defaults.msp != null ? defaults.msp : 0)),
  };
}

function normalizeSheets(raw, defaults) {
  const list = [];
  const seen = new Set();
  for (const item of raw || []) {
    const url = String((item && (item.url || item.sheetUrl)) || "").trim();
    const tab = String((item && (item.tab || item.sheetTab)) || "").trim();
    if (!url && !tab) continue;
    const key = sheetIdentity(url, tab);
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({
      id: key,
      url,
      tab,
      room: roomApp(item && item.room),
      on: !(item && item.on === false),
      ...sheetSettings(item, defaults),
    });
  }
  return list;
}

function sheetsFromFile(file) {
  const defaults = { nlhBots: file.nlhBots, ploBots: file.ploBots, dryRun: file.dryRun === true };
  if (Array.isArray(file.sheets) && file.sheets.length) return normalizeSheets(file.sheets, defaults);
  if (file.sheetUrl || file.sheetTab) return normalizeSheets([{ url: file.sheetUrl, tab: file.sheetTab, on: true }], defaults);
  return [];
}

function loadSheetConfig() {
  let file = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      file = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    } catch {
      throw new Error(`Файл ${CONFIG_PATH} не читается. Нужен JSON со ссылкой sheetUrl и названием вкладки sheetTab.`);
    }
  }
  const defaults = { nlhBots: file.nlhBots, ploBots: file.ploBots, dryRun: file.dryRun === true };
  let sheets = sheetsFromFile(file);
  const envUrl = argValue("sheet-url") || String(process.env.SHEET_URL || "").trim();
  const envTab = argValue("sheet-tab") || String(process.env.SHEET_TAB || "").trim();
  if (envUrl || envTab) {
    const envRoom = argValue("sheet-room") || String(process.env.SHEET_ROOM || "").trim();
    sheets = normalizeSheets([{ url: envUrl, tab: envTab, room: envRoom, on: true }], defaults);
  }
  const forceDry = process.argv.includes("--dry-run") || process.env.SHEET_DRY_RUN === "1";
  const forceWrite = process.env.SHEET_DRY_RUN === "0";
  if (forceDry || forceWrite) sheets = sheets.map((sheet) => ({ ...sheet, dryRun: Boolean(forceDry) }));
  const first = sheets.find((sheet) => sheet.on) || sheets[0] || { url: "", tab: "", nlhBots: 1, ploBots: 1, dryRun: false };
  return {
    sheets,
    sheetUrl: first.url || "",
    sheetTab: first.tab || "",
    dryRun: first.dryRun === true,
    nlhBots: clampBots(first.nlhBots),
    ploBots: clampBots(first.ploBots),
  };
}

function spreadsheetIdFromUrl(url) {
  const match = String(url || "").match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  return match ? match[1] : "";
}

function sheetA1(tab, a1) {
  return `'${String(tab || "").replace(/'/g, "''")}'!${a1}`;
}

function requestJson(targetUrl, options, body) {
  return new Promise((resolve, reject) => {
    const req = https.request(targetUrl, options, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        try {
          json = text ? JSON.parse(text) : null;
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.setTimeout(20000, () => req.destroy(new Error("Google API не ответил.")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function base64Url(value) {
  return Buffer.from(value).toString("base64").replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function keyPath() {
  if (fs.existsSync(KEY_PATH)) return KEY_PATH;
  const found = fs.readdirSync(ROOT).filter((name) => name.toLowerCase().endsWith(".json")).map((name) => path.join(ROOT, name)).filter((file) => {
    try {
      const json = JSON.parse(fs.readFileSync(file, "utf8"));
      return json && json.type === "service_account" && json.client_email && json.private_key;
    } catch {
      return false;
    }
  });
  if (found.length === 1) return found[0];
  if (found.length > 1) {
    throw new Error(`В папке скрипта несколько ключей: ${found.map((file) => path.basename(file)).join(", ")}. Оставь один или назови его key.json.`);
  }
  throw new Error(`Нет ключа сервисного аккаунта в ${ROOT}. Положи туда key.json или json-ключ Google.`);
}

function readKey() {
  const file = keyPath();
  let key;
  try {
    key = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`Файл ${path.basename(file)} не читается как JSON сервисного аккаунта.`);
  }
  if (!key || key.type !== "service_account" || !key.client_email || !key.private_key) {
    throw new Error(`Файл ${path.basename(file)} не является ключом сервисного аккаунта.`);
  }
  return key;
}

async function googleAccessToken(key) {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64Url(JSON.stringify({
    iss: key.client_email,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const unsigned = `${header}.${claim}`;
  const signature = crypto.createSign("RSA-SHA256").update(unsigned).sign(key.private_key);
  const assertion = `${unsigned}.${base64Url(signature)}`;
  const body = `grant_type=${encodeURIComponent("urn:ietf:params:oauth:grant-type:jwt-bearer")}&assertion=${encodeURIComponent(assertion)}`;
  const res = await requestJson("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", "content-length": Buffer.byteLength(body) },
  }, body);
  if (!res.json || !res.json.access_token) throw new Error("Ключ Google не принят.");
  return res.json.access_token;
}

function accessHint(key, status) {
  const email = key && key.client_email ? key.client_email : "client_email из key.json";
  if (status === 403) return `Google API 403. Выдай ${email} права редактора на эту таблицу.`;
  if (status === 404) return `Google API 404. Таблица не найдена. Проверь ссылку и что ${email} имеет доступ.`;
  return "";
}

async function spreadsheetTitles(key, token, sheetUrl) {
  const id = spreadsheetIdFromUrl(sheetUrl);
  if (!id) throw new Error("В ссылке нет идентификатора таблицы. Нужен адрес вида https://docs.google.com/spreadsheets/d/…");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(id)}?fields=sheets.properties.title`;
  const res = await requestJson(url, { method: "GET", headers: { authorization: `Bearer ${token}` } });
  const hint = accessHint(key, res.status);
  if (hint) throw new Error(hint);
  if (res.status !== 200 || !res.json) throw new Error(`Не удалось открыть таблицу (ответ ${res.status || "без кода"}).`);
  return (res.json.sheets || [])
    .map((sheet) => String((sheet.properties && sheet.properties.title) || "").trim())
    .filter(Boolean);
}

function tabError(name, titles) {
  const wanted = String(name || "").trim();
  const list = titles || [];
  if (!wanted) return "Название вкладки не задано.";
  if (list.includes(wanted)) return "";
  const shown = list.length ? list.join(", ") : "вкладок нет";
  return `Вкладки «${wanted}» в таблице нет. Доступные вкладки: ${shown}.`;
}

function idleMessage(config) {
  const known = (config.sheets || []).filter((sheet) => sheet.tab || sheet.url);
  if (known.length) {
    const names = known.map((sheet) => `«${sheet.tab || "без имени"}»`).join(", ");
    return `Все таблицы выключены: ${names}. Включи нужную в списке на auto-landing.`;
  }
  return `Не задано: ни одной таблицы. Добавь ссылку и точное имя вкладки в ${CONFIG_PATH}, в переменных окружения или в аргументах запуска.`;
}

async function openSheets(config) {
  const active = (config.sheets || []).filter((sheet) => sheet.on);
  if (!active.length) return { key: null, token: null, opened: [], errors: [], idle: idleMessage(config) };
  const key = readKey();
  const token = await googleAccessToken(key);
  const opened = [];
  const errors = [];
  for (const sheet of active) {
    try {
      if (!spreadsheetIdFromUrl(sheet.url)) throw new Error("В ссылке нет идентификатора таблицы. Нужен адрес вида https://docs.google.com/spreadsheets/d/…");
      if (!sheet.tab) throw new Error("Название вкладки не задано.");
      const titles = await spreadsheetTitles(key, token, sheet.url);
      const problem = tabError(sheet.tab, titles);
      if (problem) throw new Error(problem);
      opened.push({ ...sheet, spreadsheetId: spreadsheetIdFromUrl(sheet.url) });
    } catch (err) {
      errors.push({
        id: sheet.id,
        tab: sheet.tab,
        url: sheet.url,
        message: err && err.message ? err.message : String(err),
      });
    }
  }
  return { key, token, opened, errors };
}

async function assertSheetReady() {
  const config = loadSheetConfig();
  const { key, token, opened, errors, idle } = await openSheets(config);
  sheetProblems.clear();
  if (idle) {
    sheetPaused = false;
    sheetState = "ready";
    lastSheetError = idle;
    note(`[sheet] ${idle}`);
    return { config, key, token, opened };
  }
  for (const item of errors) {
    sheetProblems.set(item.id, item.message);
    note(`[sheet] «${item.tab || "таблица"}»: ${item.message}`, item.id);
  }
  if (!opened.length) throw new Error(errors.map((item) => item.message).join(" "));
  for (const sheet of opened) {
    const roomBit = roomTitle(sheet.room) ? `, рума ${roomTitle(sheet.room)}` : ", рума не выбрана";
    note(`[sheet] вкладка «${sheet.tab}»${roomBit}${sheet.dryRun ? ", dry-run" : ""}`, sheet.id);
  }
  sheetPaused = false;
  sheetState = "ready";
  lastSheetError = errors.map((item) => `«${item.tab || "таблица"}»: ${item.message}`).join(" ");
  return { config, key, token, opened };
}

function clampBots(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 1;
  return Math.min(8, Math.max(1, n));
}

function clampMsp(value) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return 0;
  return Math.min(8, Math.max(0, n));
}

function seatFamily(tokens) {
  const list = tokens || [];
  if (list.some((token) => token.startsWith("PLO"))) return "PLO";
  if (list.some((token) => token.startsWith("NLH"))) return "NLH";
  return "";
}

function openSeats(table) {
  const max = Number(table && table.maxPlayer) || 0;
  const seated = Math.max(Number(table && table.playerCount) || 0, Number(table && table.livePlayersCount) || 0);
  if (!(max > 0 && seated < max)) return 0;
  return max - seated;
}

function hasFreeSeat(table) {
  if (gameTokens(table && table.gameType).includes("MTT")) return true;
  const max = Number(table && table.maxPlayer) || 0;
  const seated = Math.max(Number(table && table.playerCount) || 0, Number(table && table.livePlayersCount) || 0);
  return max > 0 && seated < max;
}

function freeOffers(tables) {
  const offers = [];
  const seenClubs = new Set();
  const seenUnions = new Set();
  for (const table of tables || []) {
    const club = placeId(table && table.club);
    const union = placeId(table && table.league);
    if (!club) continue;
    seenClubs.add(club);
    if (union) seenUnions.add(union);
    if (!hasFreeSeat(table)) continue;
    const game = String(table.gameType || "").trim();
    const tokens = gameTokens(game);
    if (!tokens.length) continue;
    const family = seatFamily(tokens);
    const seats = family ? openSeats(table) : 1;
    if (family && seats < 1) continue;
    offers.push({
      id: String((table && table.tableId) || `${club}-${game}-${offers.length}`),
      club,
      union,
      game,
      tokens,
      family,
      seats,
      seated: Math.max(Number(table.playerCount) || 0, Number(table.livePlayersCount) || 0),
    });
  }
  return { offers, seenClubs, seenUnions };
}

function placeHit(offer, places) {
  if (places.some((place) => place.club && offer.club === place.club)) {
    return { via: "club", club: offer.club, union: offer.union };
  }
  const union = places.find((place) => place.union && offer.union === place.union);
  if (!union) return null;
  return { via: "union", club: offer.club, union: union.union };
}

function seenPlace(places, seenClubs, seenUnions) {
  return places.some((place) => (place.club && seenClubs.has(place.club)) || (place.union && seenUnions.has(place.union)));
}

function offerFit(account, offer) {
  const hit = placeHit(offer, account.places);
  if (!hit) return null;
  const token = offer.tokens.find((item) => {
    if (!account.tokens.includes(item)) return false;
    if (!offer.family) return true;
    return seatFamily([item]) === offer.family;
  });
  if (!token) return null;
  return { ...hit, game: token };
}

function samePerson(account, seat) {
  const pid = pidKey(account.pid);
  const nick = norm(account.nick);
  if (pid && pidKey(seat.pid) === pid) return true;
  return Boolean(nick) && norm(seat.nick) === nick;
}

function liveSeats(account, seated) {
  const found = [];
  const seen = new Set();
  for (const seat of seated || []) {
    if (!seat || !samePerson(account, seat)) continue;
    if (!placeHit({ club: seat.club, union: seat.union }, account.places)) continue;
    const tableId = String(seat.tableId || "");
    if (!tableId || seen.has(tableId)) continue;
    seen.add(tableId);
    found.push(seat);
  }
  return found;
}

function seatedFromActive(tables) {
  const list = [];
  for (const table of tables || []) {
    const game = String(table.currentGameType || table.gameType || "").trim();
    const family = seatFamily(gameTokens(game));
    const tableId = String(table.id || table.tableId || "");
    if (!tableId) continue;
    for (const player of table.players || []) {
      if (!player) continue;
      list.push({
        pid: String(player.pid || "").trim(),
        nick: String(player.nick || "").trim(),
        club: placeId(player.club),
        union: placeId(player.league),
        tableId,
        game,
        family,
      });
    }
  }
  return list;
}

const cooledUntil = new Map();

function coolAccount(pid) {
  const key = pidKey(pid);
  if (!key) return;
  cooledUntil.set(key, Date.now() + SEAT_WAIT_MS);
}

function accountCooled(pid) {
  const key = pidKey(pid);
  const until = cooledUntil.get(key);
  if (!until) return false;
  if (Date.now() >= until) {
    cooledUntil.delete(key);
    return false;
  }
  return true;
}

function canEnable(account) {
  return account.flag !== "1" && !account.used && !accountCooled(account.pid);
}

function planSheetUpdates(rows, tables, limits, seated, reserved) {
  const nlhBots = clampBots(limits && limits.nlhBots);
  const ploBots = clampBots(limits && limits.ploBots);
  const msp = clampMsp(limits && limits.msp);
  const limitOf = (family) => (family === "PLO" ? ploBots : nlhBots);
  const ready = (offer) => !(msp > 0 && offer.seated < msp);
  const { offers, seenClubs, seenUnions } = freeOffers(tables);
  const accounts = [];
  for (const row of rows) {
    const places = sheetPlaces(row.club);
    if (!places.length) continue;
    accounts.push({
      row: row.row,
      sheetId: row.sheetId || "",
      sheetTab: row.sheetTab || "",
      pid: String(row.pid || "").trim(),
      nick: String(row.nick || "").trim(),
      flag: String(row.flag || "").trim(),
      game: row.game,
      club: row.club,
      places,
      tokens: gameTokens(row.game),
      used: false,
    });
  }
  const enable = [];
  const skipOn = [];
  const skipType = [];
  const tablesLog = [];
  let missClub = 0;
  let fullClub = 0;
  const occupied = new Map();

  for (const account of accounts) {
    const hits = offers.map((offer) => offerFit(account, offer)).filter(Boolean);
    if (hits.length) continue;
    const sameClub = offers.filter((offer) => placeHit(offer, account.places));
    if (sameClub.length) {
      const games = [...new Set(sameClub.flatMap((offer) => offer.tokens))].join(", ");
      const hit = placeHit(sameClub[0], account.places);
      skipType.push({
        sheetId: account.sheetId,
        sheetTab: account.sheetTab,
        pid: account.pid,
        game: account.game,
        games,
        via: hit.via,
        id: hit.via === "union" ? hit.union : hit.club,
      });
      continue;
    }
    if (seenPlace(account.places, seenClubs, seenUnions)) fullClub += 1;
    else missClub += 1;
  }

  const notSeated = [];
  const counted = new Set();
  for (const account of accounts) {
    const seats = liveSeats(account, seated);
    if (seats.length) {
      account.used = true;
      for (const seat of seats) {
        counted.add(`${pidKey(account.pid)}|${seat.tableId}`);
        if (seat.family) occupied.set(seat.tableId, (occupied.get(seat.tableId) || 0) + 1);
        const hit = placeHit({ club: seat.club, union: seat.union }, account.places);
        skipOn.push({
          sheetId: account.sheetId,
          sheetTab: account.sheetTab,
          pid: account.pid,
          sheetGame: account.game,
          game: seat.game || seat.family,
          via: hit ? hit.via : "club",
          id: hit ? (hit.via === "union" ? hit.union : hit.club) : (seat.club || ""),
          tableId: seat.tableId,
        });
      }
      continue;
    }
  }
  for (const hold of reserved || []) {
    const account = accounts.find((item) => samePerson(item, hold));
    if (account) account.used = true;
    const tableId = String(hold.tableId || "");
    const mark = `${pidKey(hold.pid)}|${tableId}`;
    if (!tableId || counted.has(mark)) continue;
    counted.add(mark);
    if (hold.family) occupied.set(tableId, (occupied.get(tableId) || 0) + 1);
  }
  for (const account of accounts) {
    if (account.flag !== "1" || account.used) continue;
    const offer = offers.find((item) => item.family && offerFit(account, item));
    if (!offer) continue;
    const fit = offerFit(account, offer);
    notSeated.push({
      sheetId: account.sheetId,
      sheetTab: account.sheetTab,
      pid: account.pid,
      sheetGame: account.game,
      game: fit.game,
      via: fit.via,
      id: fit.via === "union" ? fit.union : fit.club,
    });
  }

  const early = new Map();
  const capped = offers.filter((offer) => offer.family).slice().sort((a, b) => (
    a.family.localeCompare(b.family) || a.club.localeCompare(b.club, undefined, { numeric: true }) || a.id.localeCompare(b.id)
  ));
  for (const offer of capped) {
    if (!ready(offer)) {
      const waiting = accounts.some((account) => canEnable(account) && offerFit(account, offer));
      if (waiting) {
        const key = `${offer.family}|${offer.club}|${offer.seated}`;
        early.set(key, (early.get(key) || 0) + 1);
      }
      continue;
    }
    const bots = occupied.get(offer.id) || 0;
    const limit = limitOf(offer.family);
    const need = Math.max(0, Math.min(limit - bots, offer.seats));
    const pool = accounts.filter((account) => canEnable(account) && offerFit(account, offer));
    const picked = pool.slice(0, need);
    for (const account of picked) {
      account.used = true;
      const fit = offerFit(account, offer);
      enable.push({
        row: account.row,
        sheetId: account.sheetId,
        sheetTab: account.sheetTab,
        pid: account.pid,
        nick: account.nick,
        sheetGame: account.game,
        game: fit.game,
        via: fit.via,
        id: fit.via === "union" ? fit.union : fit.club,
        tableId: offer.id,
        club: offer.club,
      });
    }
    if (bots || picked.length || pool.length) {
      tablesLog.push({
        family: offer.family,
        club: offer.club,
        bots,
        limit,
        seats: offer.seats,
        pids: picked.map((account) => account.pid).filter(Boolean),
      });
    }
  }

  for (const offer of offers.filter((item) => !item.family)) {
    for (const account of accounts) {
      if (!canEnable(account)) continue;
      const fit = offerFit(account, offer);
      if (!fit) continue;
      account.used = true;
      enable.push({
        row: account.row,
        sheetId: account.sheetId,
        sheetTab: account.sheetTab,
        pid: account.pid,
        nick: account.nick,
        sheetGame: account.game,
        game: fit.game,
        via: fit.via,
        id: fit.via === "union" ? fit.union : fit.club,
        tableId: offer.id,
        club: offer.club,
      });
    }
  }

  const earlyLogs = [];
  for (const [key, count] of early) {
    const parts = key.split("|");
    earlyLogs.push({
      early: true,
      family: parts[0],
      club: parts[1],
      seated: Number(parts[2]),
      msp,
      count,
      pids: [],
    });
  }
  tablesLog.unshift(...earlyLogs);

  return { enable, skipOn, skipType, notSeated, missClub, fullClub, tablesLog };
}

function columnCells(range) {
  const values = (range && range.values) || [];
  return values.map((row) => String((row && row[0]) || "").trim());
}

async function readAccountRows(ctx) {
  const ranges = ["A:A", "G:G", "I:I", "J:J", "V:V", "W:W"].map((a1) => `ranges=${encodeURIComponent(sheetA1(ctx.tab, a1))}`);
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(ctx.id)}/values:batchGet?${ranges.join("&")}`;
  const res = await requestJson(url, { method: "GET", headers: { authorization: `Bearer ${ctx.token}` } });
  const hint = accessHint(ctx.key, res.status);
  if (hint) throw new Error(hint);
  if (res.status !== 200 || !res.json) throw new Error(`Не удалось прочитать вкладку (ответ ${res.status || "без кода"}).`);
  const got = res.json.valueRanges || [];
  const flags = columnCells(got[0]);
  const nicks = columnCells(got[1]);
  const games = columnCells(got[2]);
  const limits = columnCells(got[3]);
  const pids = columnCells(got[4]);
  const clubs = columnCells(got[5]);
  const count = Math.max(flags.length, games.length, nicks.length, limits.length, pids.length, clubs.length);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    if (!clubs[i] && !pids[i]) continue;
    rows.push({
      row: i + 1,
      flag: flags[i] || "",
      nick: nicks[i] || "",
      game: games[i] || "",
      limits: limits[i] || "",
      pid: pids[i] || "",
      club: clubs[i] || "",
    });
  }
  return rows;
}

async function writeFlag(ctx, row, value = "1") {
  const range = encodeURIComponent(sheetA1(ctx.tab, `A${row}`));
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(ctx.id)}/values/${range}?valueInputOption=RAW`;
  const body = JSON.stringify({ values: [[String(value)]] });
  const res = await requestJson(url, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${ctx.token}`,
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    },
  }, body);
  const hint = accessHint(ctx.key, res.status);
  if (hint) throw new Error(hint);
  if (res.status !== 200) throw new Error(`Не удалось записать A${row} (ответ ${res.status || "без кода"}).`);
}

function matchLabel(item) {
  if (item.via === "union") return `союз ${item.id}`;
  return `клуб ${item.id}`;
}

function pidLabel(pid) {
  const id = String(pid || "").trim();
  if (!id) return "pid нет";
  return /^pid/i.test(id) ? id : `pid ${id}`;
}

function logPlan(sheetId, tab, plan, dryRun) {
  const say = (line) => note(line, sheetId);
  say(`[sheet] сверка вкладки «${tab}»`);
  for (const table of plan.tablesLog || []) {
    if (table.early) {
      say(`[sheet] стол ${table.family}, клуб ${table.club}: за столом ${table.seated}, столов ${table.count}, msp ${table.msp} — рано`);
      continue;
    }
    const picked = table.pids.length ? table.pids.map((pid) => pidLabel(pid)).join(", ") : "никого";
    say(`[sheet] стол ${table.family}, клуб ${table.club}: ботов ${table.bots} из ${table.limit}, мест ${table.seats}, включаю ${picked}`);
  }
  for (const item of plan.enable) {
    const action = dryRun ? "dry-run, A не менялась" : "колонка A = 1";
    say(`[sheet] ${pidLabel(item.pid)}: ${matchLabel(item)}, в ячейке «${item.sheetGame}» совпал ${item.game} — ${action}`);
  }
  for (const item of plan.skipOn) {
    say(`[sheet] ${pidLabel(item.pid)}: ${matchLabel(item)}, стол ${item.tableId}, ${item.game} — играет`);
  }
  for (const item of plan.notSeated || []) {
    say(`[sheet] ${pidLabel(item.pid)}: ${matchLabel(item)}, в ячейке «${item.sheetGame}» совпал ${item.game} — включен, за столом нет`);
  }
  for (const item of plan.skipType) {
    say(`[sheet] ${pidLabel(item.pid)}: ${matchLabel(item)} совпал, в ячейке «${item.game}» нет ни одного из свободных типов (${item.games}) — пропуск`);
  }
  if (plan.missClub || plan.fullClub) {
    say(`[sheet] пропуск: клуб не найден ${plan.missClub}, свободных мест нет ${plan.fullClub}`);
  }
}

async function readOpenedRows(key, token, opened) {
  const rows = [];
  const contexts = new Map();
  for (const sheet of opened) {
    const ctx = { key, token, id: sheet.spreadsheetId, tab: sheet.tab, sheetId: sheet.id };
    contexts.set(sheet.id, ctx);
    const got = await readAccountRows(ctx);
    for (const row of got) {
      row.sheetId = sheet.id;
      row.sheetTab = sheet.tab;
      rows.push(row);
    }
  }
  return { rows, contexts };
}

const seatWatches = new Map();
let seatTimer = null;
let loadActiveTables = async () => ({ ok: false, tables: [] });
let requestRescan = () => {};

function setActiveTableLoader(loader) {
  if (typeof loader === "function") loadActiveTables = loader;
}

function setRescan(runner) {
  if (typeof runner === "function") requestRescan = runner;
}

function activeHolds(sheetId) {
  const holds = [];
  for (const state of seatWatches.values()) {
    if (state.sheetId === sheetId) holds.push(state);
  }
  return holds;
}

function watchKey(task) {
  const pid = pidKey(task && task.pid);
  return `${task && task.sheetId}::${pid || `row${task && task.row}`}`;
}

function playerMatches(player, task) {
  if (!player) return false;
  const pid = pidKey(task.pid);
  if (pid && pidKey(player.pid) === pid) return true;
  const nick = norm(task.nick);
  return Boolean(nick) && norm(player.nick) === nick;
}

function playerAtTable(tables, task) {
  const tableId = String(task && task.tableId || "");
  if (!tableId) return false;
  for (const table of tables || []) {
    const id = String(table.id || table.tableId || "");
    if (id !== tableId) continue;
    if ((table.players || []).some((player) => playerMatches(player, task))) return true;
  }
  return false;
}

function seatWaitText() {
  const seconds = Math.round(SEAT_WAIT_MS / 1000);
  if (seconds % 60 === 0) return `${seconds / 60} минут`;
  return `${seconds} с`;
}

function releaseSeatTimer() {
  if (seatWatches.size || !seatTimer) return;
  clearInterval(seatTimer);
  seatTimer = null;
}

function ensureSeatTimer() {
  if (seatTimer) return;
  seatTimer = setInterval(() => {
    for (const key of [...seatWatches.keys()]) {
      pollSeatWatch(key).catch(() => {});
    }
    releaseSeatTimer();
  }, SEAT_POLL_MS);
}

function startSeatWatch(task) {
  if (!task || !task.sheetId || !roomApp(task.room) || !task.tableId) return false;
  const key = watchKey(task);
  if (seatWatches.has(key)) return false;
  seatWatches.set(key, {
    ...task,
    room: roomApp(task.room),
    started: Date.now() - Math.max(0, Number(task.alreadyMs) || 0),
    busy: false,
  });
  ensureSeatTimer();
  pollSeatWatch(key).catch(() => {});
  return true;
}

async function missSeat(state) {
  const config = loadSheetConfig();
  const { key, token, opened } = await openSheets(config);
  const sheet = (opened || []).find((item) => item.id === state.sheetId);
  const who = pidLabel(state.pid);
  const room = roomTitle(state.room) || state.room;
  const club = state.club || "—";
  if (!sheet || sheet.dryRun) {
    note(`[alert] ${room}, ${who}: клуб ${club}, стол ${state.tableId} — не сел за стол в течение ${seatWaitText()}. A не меняю.`, state.sheetId, "error");
    return;
  }
  const ctx = { key, token, id: sheet.spreadsheetId, tab: sheet.tab };
  await writeFlag(ctx, state.row, "0");
  coolAccount(state.pid);
  const known = knownAccounts.find((row) => row.sheetId === state.sheetId && row.row === state.row);
  if (known) known.flag = "0";
  note(`[alert] ${room}, ${who}: клуб ${club}, стол ${state.tableId} — не сел за стол в течение ${seatWaitText()}, колонка A = 0`, state.sheetId, "error");
  requestRescan();
}

async function pollSeatWatch(key) {
  const state = seatWatches.get(key);
  if (!state || state.busy) return;
  state.busy = true;
  try {
    const loaded = await loadActiveTables(state.room);
    const tables = loaded && loaded.ok ? loaded.tables : null;
    const who = pidLabel(state.pid);
    const room = roomTitle(state.room) || state.room;
    const club = state.club || "—";
    if (tables && playerAtTable(tables, state)) {
      seatWatches.delete(key);
      note(`[seat] ${room}, ${who}: сел за стол ${state.tableId}, клуб ${club}`, state.sheetId);
      return;
    }
    if (Date.now() - state.started < SEAT_WAIT_MS) return;
    if (!tables) {
      if (!state.finalWarned) {
        state.finalWarned = true;
        note(`[alert] ${room}, ${who}: финальная проверка стола ${state.tableId} не прошла, HammerFell не ответил. A не меняю.`, state.sheetId, "error");
      }
      return;
    }
    await missSeat(state);
    seatWatches.delete(key);
  } catch (err) {
    if (state && Date.now() - state.started >= SEAT_WAIT_MS && seatWatches.get(key) === state) {
      note(`[sheet] ${pidLabel(state.pid)}: ${err && err.message ? err.message : err}`, state.sheetId, "error");
    }
  } finally {
    if (seatWatches.get(key) === state) state.busy = false;
    releaseSeatTimer();
  }
}

function tablesForSheet(tablesByRoom, sheet) {
  if (!tablesByRoom || typeof tablesByRoom !== "object" || Array.isArray(tablesByRoom)) {
    return { tables: [], missing: true };
  }
  if (!Object.prototype.hasOwnProperty.call(tablesByRoom, sheet.room)) {
    return { tables: [], missing: true };
  }
  const tables = tablesByRoom[sheet.room];
  if (!Array.isArray(tables)) return { tables: [], missing: true };
  return { tables, missing: false };
}

async function updateMatchedClubs(tablesByRoom) {
  if (sheetPaused) return null;
  try {
    const config = loadSheetConfig();
    const { key, token, opened, errors, idle } = await openSheets(config);
    if (idle) {
      if (lastSheetError !== idle) {
        lastSheetError = idle;
        note(`[sheet] ${idle}`);
      }
      return null;
    }
    for (const item of errors) {
      sheetProblems.set(item.id, item.message);
      note(`[sheet] «${item.tab || "таблица"}»: ${item.message}`, item.id);
    }
    if (!opened.length) throw new Error(errors.map((item) => item.message).join(" ") || "Нет включённых таблиц");
    const activeCache = new Map();
    const playersForRoom = async (room) => {
      if (activeCache.has(room)) return activeCache.get(room);
      let result = { ok: false, seated: [] };
      try {
        const loaded = await loadActiveTables(room);
        if (loaded && loaded.ok) result = { ok: true, seated: seatedFromActive(loaded.tables) };
      } catch {
        result = { ok: false, seated: [] };
      }
      activeCache.set(room, result);
      return result;
    };
    const rows = [];
    for (const sheet of opened) {
      sheetProblems.delete(sheet.id);
      const ctx = { key, token, id: sheet.spreadsheetId, tab: sheet.tab, sheetId: sheet.id };
      try {
        const got = await readAccountRows(ctx);
        for (const row of got) {
          row.sheetId = sheet.id;
          row.sheetTab = sheet.tab;
          rows.push(row);
        }
        if (!sheet.room) {
          note(`[sheet] «${sheet.tab}»: рума не выбрана, сверка пропущена`, sheet.id);
          continue;
        }
        const pack = tablesForSheet(tablesByRoom, sheet);
        if (pack.missing) {
          note(`[sheet] «${sheet.tab}»: HammerFell ${roomTitle(sheet.room)} не ответил, сверка пропущена`, sheet.id);
          continue;
        }
        const planned = sheet.ignore ? got.filter((row) => !rowIgnored(sheet.ignore, row.row)) : got;
        if (sheet.ignore) note(`[sheet] игнорирую ячейки ${sheet.ignore}`, sheet.id);
        const live = await playersForRoom(sheet.room);
        if (!live.ok) {
          note(`[sheet] «${sheet.tab}»: HammerFell ${roomTitle(sheet.room)} не отдал, кто сидит за столами. Посадку не меняю.`, sheet.id);
          continue;
        }
        const holds = activeHolds(sheet.id);
        if (!sheet.dryRun) {
          for (const row of planned) {
            if (String(row.flag || "").trim() !== "1") continue;
            if (holds.some((hold) => samePerson(row, hold))) continue;
            const account = { pid: row.pid, nick: row.nick, places: sheetPlaces(row.club) };
            if (!account.places.length || liveSeats(account, live.seated).length) continue;
            try {
              await writeFlag(ctx, row.row, "0");
              row.flag = "0";
              coolAccount(row.pid);
              const known = rows.find((item) => item.sheetId === sheet.id && item.row === row.row);
              if (known) known.flag = "0";
              const place = account.places[0];
              const where = place.union ? `союз ${place.union}` : `клуб ${place.club}`;
              note(`[alert] ${roomTitle(sheet.room)}, ${pidLabel(row.pid)}: ${where} — не сел за стол в течение ${seatWaitText()}, колонка A = 0`, sheet.id, "error");
            } catch (err) {
              note(`[sheet] ${pidLabel(row.pid)}: ${err && err.message ? err.message : err}`, sheet.id, "error");
            }
          }
        }
        const plan = planSheetUpdates(planned, pack.tables, sheet, live.seated, holds);
        logPlan(sheet.id, sheet.tab, plan, sheet.dryRun);
        if (sheet.dryRun) continue;
        for (const item of plan.enable) {
          try {
            await writeFlag(ctx, item.row);
            const known = rows.find((row) => row.sheetId === sheet.id && row.row === item.row);
            if (known) known.flag = "1";
            const started = startSeatWatch({
              sheetId: sheet.id,
              room: sheet.room,
              pid: item.pid,
              nick: item.nick,
              tableId: item.tableId,
              club: item.club,
              family: seatFamily(gameTokens(item.game)),
              row: item.row,
            });
            if (started) {
              note(`[seat] ${roomTitle(sheet.room)}, ${pidLabel(item.pid)}: жду посадку за стол ${item.tableId}, клуб ${item.club || "—"}`, sheet.id);
            }
          } catch (err) {
            note(`[sheet] ${pidLabel(item.pid)}: ${err && err.message ? err.message : err}`, sheet.id);
          }
        }
      } catch (err) {
        const message = err && err.message ? err.message : String(err);
        sheetProblems.set(sheet.id, message);
        note(`[sheet] «${sheet.tab}»: ${message}`, sheet.id);
      }
    }
    knownAccounts = rows;
    lastSheetError = errors.map((item) => `«${item.tab || "таблица"}»: ${item.message}`).join(" ");
    return true;
  } catch (err) {
    note(`[sheet] сверка пропущена: ${err && err.message ? err.message : err}`);
    return null;
  }
}

function sidebarSheets() {
  try {
    return loadSheetConfig().sheets.map(({ id, tab, on, dryRun }) => ({
      id, tab, on, dryRun, error: Boolean(sheetProblems.get(id) || sheetState === "error"),
    }));
  } catch {
    return [];
  }
}

function publicLanding() {
  let config = { sheetUrl: "", sheetTab: "", dryRun: true };
  let configError = "";
  try {
    config = loadSheetConfig();
  } catch (err) {
    configError = err && err.message ? err.message : String(err);
  }
  let clientEmail = "";
  let keyError = "";
  try {
    clientEmail = readKey().client_email;
  } catch (err) {
    keyError = err && err.message ? err.message : String(err);
  }
  const sheets = (config.sheets || []).map((sheet) => ({
    id: sheet.id,
    url: sheet.url,
    tab: sheet.tab,
    room: sheet.room || "",
    roomName: roomTitle(sheet.room),
    on: sheet.on !== false,
    nlhBots: sheet.nlhBots,
    ploBots: sheet.ploBots,
    dryRun: sheet.dryRun === true,
    ignore: sheet.ignore || "",
    msp: sheet.msp || 0,
    error: sheetProblems.get(sheet.id) || "",
  }));
  return {
    ok: sheetState === "ready",
    sheetUrl: config.sheetUrl,
    sheetTab: config.sheetTab,
    rooms: ROOMS.map((room) => ({ app: room.app, name: room.name })),
    sheets,
    dryRun: config.dryRun,
    nlhBots: config.nlhBots,
    ploBots: config.ploBots,
    keyOk: !keyError,
    clientEmail,
    keyError,
    error: lastSheetError || configError,
    log: sheetLog.slice(),
  };
}

async function connectLanding(input) {
  const previous = loadSheetConfig();
  const defaults = {
    nlhBots: previous.nlhBots,
    ploBots: previous.ploBots,
    dryRun: previous.dryRun === true,
  };
  const incoming = Array.isArray(input && input.sheets)
    ? input.sheets
    : [{ url: input && input.sheetUrl, tab: input && input.sheetTab, on: true }];
  const sheets = normalizeSheets(incoming, defaults);
  const first = sheets.find((sheet) => sheet.on) || sheets[0] || { url: "", tab: "", nlhBots: 1, ploBots: 1, dryRun: false };
  const next = {
    sheetUrl: first.url || "",
    sheetTab: first.tab || "",
    dryRun: first.dryRun === true,
    nlhBots: first.nlhBots,
    ploBots: first.ploBots,
    sheets: sheets.map((sheet) => ({
      url: sheet.url,
      tab: sheet.tab,
      room: sheet.room,
      on: sheet.on,
      nlhBots: sheet.nlhBots,
      ploBots: sheet.ploBots,
      dryRun: sheet.dryRun,
      ignore: sheet.ignore || "",
      msp: sheet.msp || 0,
    })),
  };
  writeAtomic(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`);
  if (input && input.check === false) {
    sheetPaused = false;
    if (sheetState === "off") sheetState = "ready";
    return publicLanding();
  }
  knownAccounts = [];
  try {
    await assertSheetReady();
    return publicLanding();
  } catch (err) {
    const message = err && err.message ? err.message : String(err);
    pauseSheetSync(message, "error");
    return publicLanding();
  }
}

function pidKey(value) {
  return String(value || "").trim().toLowerCase().replace(/^pid/, "");
}

function publicAccount(row) {
  return {
    pid: row.pid || "",
    on: String(row.flag || "").trim() === "1",
    nick: row.nick || "",
    game: row.game || "",
    limits: row.limits || "",
    club: row.club || "",
    sheetTab: row.sheetTab || "",
  };
}

async function rememberAccounts() {
  if (knownAccounts.length) return knownAccounts;
  const config = loadSheetConfig();
  const { key, token, opened, errors, idle } = await openSheets(config);
  if (!opened.length) throw new Error(idle || errors.map((item) => item.message).filter(Boolean).join(" ") || "Нет включённых таблиц");
  const { rows } = await readOpenedRows(key, token, opened);
  knownAccounts = rows;
  return knownAccounts;
}

async function landingView(pid, sheetId) {
  const view = publicLanding();
  const wanted = String(sheetId || "").trim();
  if (!wanted) return view;
  const sheet = (view.sheets || []).find((item) => item.id === wanted) || null;
  if (!sheet) return { ...view, sheet: null, log: [] };
  const lines = sheetLines(wanted);
  const needle = pidKey(pid);
  if (!needle) return { ...view, sheet, log: lines };
  if (needle.length < 3) return { ...view, sheet, accounts: [], log: [], searchShort: true };
  try {
    await rememberAccounts();
  } catch (err) {
    return { ...view, sheet, accounts: [], log: [], searchError: err && err.message ? err.message : String(err) };
  }
  const accounts = knownAccounts.filter((row) => {
    if (row.sheetId !== wanted) return false;
    const id = pidKey(row.pid);
    return id === needle || id.includes(needle);
  }).map(publicAccount);
  const log = lines.filter((line) => line.toLowerCase().includes(needle));
  return { ...view, sheet, accounts, log };
}

module.exports = {
  sidebarSheets,
  SEAT_WAIT_MS,
  assertSheetReady,
  connectLanding,
  landingView,
  pauseSheetSync,
  playerAtTable,
  publicLanding,
  clubIds,
  clubKey,
  sheetPlaces,
  gameTokens,
  hasFreeSeat,
  loadSheetConfig,
  ignoreSpec,
  planSheetUpdates,
  rowIgnored,
  setActiveTableLoader,
  setRescan,
  startSeatWatch,
  updateMatchedClubs,
};
