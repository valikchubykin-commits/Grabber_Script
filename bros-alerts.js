"use strict";

const fs = require("fs");
const { readObject, writeAtomic } = require("./state-files");
const https = require("https");
const path = require("path");
const { classify, stakeOf, cleanId } = require("./parser");
const { superIdOf, superTitle, unionTitle } = require("./seating");

const STATE_PATH = path.join(__dirname, "output", "bros-alerts.json");
const CASH_ENV = path.join(__dirname, "cash", ".env");
const MTT_ENV = path.join(__dirname, "mtt", ".env.bros");
const RULE = "-------------------------------------";

function readEnvFile(file) {
  const out = {};
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return out;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (!match) continue;
    out[match[1]] = match[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function creds(kind) {
  const env = readEnvFile(kind === "mtt" ? MTT_ENV : CASH_ENV);
  const token = String(env.TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(env.TELEGRAM_CHAT_ID || "").trim();
  if (!token || !chatId) return null;
  return { token, chatId };
}

function emptyState() {
  return {
    version: 1,
    alertPlayers: 2,
    cashOn: true,
    mttOn: true,
    seededCash: false,
    seededMtt: false,
    seenCash: {},
    seenMtt: {},
    welcomed: { cash: false, mtt: false },
    lastCashAt: 0,
    lastMttAt: 0,
    lastCashCount: 0,
    lastMttCount: 0,
    cashRows: [],
    mttRows: [],
    listen: { cash: true, mtt: true },
  };
}

function readState() {
  const raw = readObject(STATE_PATH, {});
  const defaults = emptyState();
  return { ...defaults, ...raw, welcomed: { ...defaults.welcomed, ...raw.welcomed }, listen: { ...defaults.listen, ...raw.listen } };
}

function writeState(state) {
  writeAtomic(STATE_PATH, JSON.stringify(state));
}

function clampPlayers(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return 2;
  return Math.min(9, Math.max(1, n));
}

function ruCount(n, one, few, many) {
  const value = Math.abs(Number(n) || 0);
  const n10 = value % 10;
  const n100 = value % 100;
  const word = n10 === 1 && n100 !== 11 ? one : n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14) ? few : many;
  return `${value} ${word}`;
}

function esc(value) {
  return String(value ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function sub(html) {
  return `\u00A0\u00A0\u00A0${html}`;
}

function clock(ms) {
  const shifted = new Date((ms || Date.now()) + 3 * 60 * 60 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(shifted.getUTCDate())}.${p(shifted.getUTCMonth() + 1)} ${p(shifted.getUTCHours())}:${p(shifted.getUTCMinutes())}`;
}

function isSpn(table) {
  const game = String(table && table.gameType || "").toUpperCase();
  const name = String(table && table.tableName || "").toUpperCase();
  if (/SPN/.test(game)) return true;
  return /(^|[^A-Z0-9])SPN([^A-Z0-9]|$)/.test(name);
}

function picked(picks, clubId, kind) {
  const row = picks && picks[clubId];
  return Boolean(row && row[kind]);
}

function describe(table) {
  const info = classify(table);
  const clubId = cleanId(table.club);
  const league = cleanId(table.league);
  const superId = superIdOf(league, table.superLeague);
  const players = Math.max(Number(table.playerCount) || 0, Number(table.livePlayersCount) || 0);
  return {
    id: String(table.tableId || ""),
    kind: info.kind,
    family: info.kind === "mtt" ? (info.size || "NLH") : (info.size || info.family || "NLH"),
    stake: stakeOf(table),
    players,
    max: Number(table.maxPlayer) || 0,
    name: String(table.tableName || table.tableId || "").trim().slice(0, 42),
    clubId,
    clubName: clubId ? `Клуб ${clubId}` : "",
    unionId: league,
    unionName: unionTitle(league),
    superName: superTitle(superId),
    group: league ? unionTitle(league) : (clubId ? `Клуб ${clubId}` : "Без клуба"),
    icon: league ? "🤝" : "🏠",
  };
}

function sameGroup(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.group)) map.set(row.group, []);
    map.get(row.group).push(row);
  }
  return map;
}

function chunk(text) {
  const parts = String(text || "").split("\n\n");
  const messages = [];
  let body = "";
  for (const part of parts) {
    const next = body ? `${body}\n\n${part}` : part;
    if (next.length > 3800 && body) {
      messages.push(body);
      body = part;
    } else body = next;
  }
  if (body) messages.push(body);
  return messages.length ? messages : [];
}

function cashLine(row) {
  const label = `${row.family} ${row.stake}`.trim();
  return sub(`💰 <b>${esc(label)}</b> · 👤 ${ruCount(row.players, "игрок", "игрока", "игроков")}`);
}

function newCashText(rows) {
  if (!rows.length) return [];
  const blocks = [];
  for (const [group, list] of sameGroup(rows)) {
    const players = list.reduce((sum, row) => sum + row.players, 0);
    const lines = [
      RULE,
      `${list[0].icon} <b>${esc(group)}</b> · ${ruCount(list.length, "стол", "стола", "столов")} · 👤 ${ruCount(players, "игрок", "игрока", "игроков")}`,
    ];
    if (list[0].superName) lines.splice(1, 0, esc(list[0].superName));
    for (const row of list.slice(0, 8)) lines.push(cashLine(row));
    if (list.length > 8) lines.push(sub(`ещё ${list.length - 8}`));
    blocks.push(lines.join("\n"));
  }
  return chunk([`🟢 <b>НОВЫЕ СТОЛЫ</b> · ${rows.length} · ${clock()}`, ...blocks].join("\n\n"));
}

function seatText(changes) {
  if (!changes.length) return [];
  const blocks = [];
  const grouped = sameGroup(changes.map((change) => change.row));
  for (const [group, list] of grouped) {
    const lines = [RULE, `${list[0].icon} <b>${esc(group)}</b>`];
    if (list[0].superName) lines.splice(1, 0, esc(list[0].superName));
    for (const row of list) {
      const change = changes.find((item) => item.row === row);
      const label = `${row.family} ${row.stake}`.trim();
      lines.push(sub(`💰 <b>${esc(label)}</b> · 👤 ${change.before} → ${change.after}`));
    }
    blocks.push(lines.join("\n"));
  }
  return chunk([`👥 <b>ИГРОКИ</b> · ${changes.length} · ${clock()}`, ...blocks].join("\n\n"));
}

function newMttText(rows) {
  if (!rows.length) return [];
  const blocks = [];
  for (const [group, list] of sameGroup(rows)) {
    const lines = [RULE, `${list[0].icon} <b>${esc(group)}</b>`];
    if (list[0].superName) lines.splice(1, 0, esc(list[0].superName));
    for (const row of list.slice(0, 8)) {
      const seats = row.max ? `${row.players}/${row.max}` : String(row.players);
      const stake = row.stake && row.stake !== "без лимита" ? ` · блайнд ${esc(row.stake)}` : "";
      lines.push(sub(`🏆 <b>${esc(row.name || row.family)}</b> · ${esc(row.family)} · 👤 ${esc(seats)}${stake}`));
    }
    if (list.length > 8) lines.push(sub(`ещё ${list.length - 8}`));
    blocks.push(lines.join("\n"));
  }
  return chunk([`🎯 <b>НОВЫЕ MTT</b> · ${rows.length} · ${clock()}`, ...blocks].join("\n\n"));
}

function cashNowText(rows) {
  if (!rows.length) return `📡 <b>Bros · кэш</b> · ${clock()}\n\nСейчас отмеченных кэш-столов нет.`;
  const byStake = new Map();
  for (const row of rows) {
    const key = `${row.group}|${row.family} ${row.stake}`;
    if (!byStake.has(key)) byStake.set(key, { ...row, tables: 0, players: 0 });
    const item = byStake.get(key);
    item.tables += 1;
    item.players += row.players;
  }
  const grouped = sameGroup([...byStake.values()]);
  const blocks = [];
  let tables = 0;
  let players = 0;
  for (const [group, list] of grouped) {
    const gTables = list.reduce((sum, row) => sum + row.tables, 0);
    const gPlayers = list.reduce((sum, row) => sum + row.players, 0);
    tables += gTables;
    players += gPlayers;
    const lines = [RULE, `${list[0].icon} <b>${esc(group)}</b> · ${ruCount(gTables, "стол", "стола", "столов")} · 👤 ${ruCount(gPlayers, "игрок", "игрока", "игроков")}`];
    for (const row of list.sort((a, b) => b.players - a.players).slice(0, 10)) {
      lines.push(sub(`💰 <b>${esc(`${row.family} ${row.stake}`.trim())}</b> · ${ruCount(row.tables, "стол", "стола", "столов")} · 👤 ${row.players}`));
    }
    blocks.push(lines.join("\n"));
  }
  return [`📡 <b>Bros · кэш</b> · ${ruCount(tables, "стол", "стола", "столов")} · 👤 ${ruCount(players, "игрок", "игрока", "игроков")} · ${clock()}`, ...blocks].join("\n\n");
}

function mttNowText(rows) {
  if (!rows.length) return `🎯 <b>Bros · MTT</b> · ${clock()}\n\nСейчас отмеченных турниров нет.`;
  const blocks = [];
  for (const [group, list] of sameGroup(rows)) {
    const lines = [RULE, `${list[0].icon} <b>${esc(group)}</b> · ${ruCount(list.length, "турнир", "турнира", "турниров")}`];
    for (const row of list.slice(0, 10)) {
      const seats = row.max ? `${row.players}/${row.max}` : String(row.players);
      lines.push(sub(`🏆 <b>${esc(row.name || row.family)}</b> · ${esc(row.family)} · 👤 ${esc(seats)}`));
    }
    blocks.push(lines.join("\n"));
  }
  return [`🎯 <b>Bros · MTT</b> · ${ruCount(rows.length, "турнир", "турнира", "турниров")} · ${clock()}`, ...blocks].join("\n\n");
}

function keyboard(kind) {
  const text = kind === "cash" ? "📡 Кэш сейчас" : "🏆 MTT сейчас";
  const data = kind === "cash" ? "parser_cash" : "parser_mtt";
  return { inline_keyboard: [[{ text, callback_data: data }]] };
}

function plan(state, tables, picks) {
  const need = clampPlayers(state.alertPlayers);
  const prevCash = state.seenCash || {};
  const prevMtt = state.seenMtt || {};
  const nextCash = {};
  const nextMtt = {};
  const cashRows = [];
  const mttRows = [];
  const cashFresh = [];
  const seatChanges = [];
  const mttFresh = [];
  for (const table of tables || []) {
    if (isSpn(table)) continue;
    const row = describe(table);
    if (!row.id || !row.clubId || !picked(picks, row.clubId, row.kind)) continue;
    if (row.kind === "mtt") {
      mttRows.push(row);
      nextMtt[row.id] = row.players;
      if (state.seededMtt && !Object.prototype.hasOwnProperty.call(prevMtt, row.id)) mttFresh.push(row);
      continue;
    }
    cashRows.push(row);
    const before = Object.prototype.hasOwnProperty.call(prevCash, row.id) ? Number(prevCash[row.id]) || 0 : null;
    nextCash[row.id] = row.players;
    if (!state.seededCash) continue;
    if (before == null && row.players >= need) cashFresh.push(row);
    else if (before != null && before < need && row.players >= need) seatChanges.push({ row, before, after: row.players });
  }
  return { need, nextCash, nextMtt, cashRows, mttRows, cashFresh, seatChanges, mttFresh };
}

function tgCall(token, method, body, timeout) {
  const payload = Buffer.from(JSON.stringify(body || {}));
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: "api.telegram.org",
      path: `/bot${token}/${method}`,
      method: "POST",
      headers: { "content-type": "application/json", "content-length": payload.length },
      timeout: timeout || 20000,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let data = {};
        try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { data = {}; }
        if (res.statusCode === 409) {
          const err = new Error("conflict");
          err.code = 409;
          reject(err);
          return;
        }
        if ((res.statusCode || 0) < 200 || (res.statusCode || 0) >= 300 || !data.ok) {
          reject(new Error(`TG ${method} ${res.statusCode || 0}`));
          return;
        }
        resolve(data.result);
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.write(payload);
    req.end();
  });
}

async function sendMessages(kind, messages) {
  const access = creds(kind);
  if (!access) throw new Error("Не настроен чат " + kind);
  if (!messages.length) throw new Error("Нет сообщений для отправки");
  for (let i = 0; i < messages.length; i += 1) {
    await tgCall(access.token, "sendMessage", {
      chat_id: access.chatId,
      text: messages[i],
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: i === messages.length - 1 ? keyboard(kind) : undefined,
    });
  }
  return true;
}

let chain = Promise.resolve();
function locked(fn) {
  const run = chain.then(fn, fn);
  chain = run.then(() => {}, () => {});
  return run;
}

function publicView(state) {
  const current = state || readState();
  return {
    ok: true,
    alertPlayers: clampPlayers(current.alertPlayers),
    cashOn: current.cashOn !== false,
    mttOn: current.mttOn !== false,
    cashReady: Boolean(creds("cash")),
    mttReady: Boolean(creds("mtt")),
    cashListen: current.listen.cash !== false,
    mttListen: current.listen.mtt !== false,
    seededCash: Boolean(current.seededCash),
    seededMtt: Boolean(current.seededMtt),
    lastCashAt: Number(current.lastCashAt) || 0,
    lastMttAt: Number(current.lastMttAt) || 0,
    lastCashCount: Number(current.lastCashCount) || 0,
    lastMttCount: Number(current.lastMttCount) || 0,
    cashError: Boolean(current.cashError),
    mttError: Boolean(current.mttError),
    cashTables: (current.cashRows || []).length,
    mttTables: (current.mttRows || []).length,
  };
}

function updateSettings(patch) {
  return locked(() => {
    const state = readState();
    if (patch && Object.prototype.hasOwnProperty.call(patch, "alertPlayers")) state.alertPlayers = clampPlayers(patch.alertPlayers);
    if (patch && Object.prototype.hasOwnProperty.call(patch, "cashOn")) state.cashOn = Boolean(patch.cashOn);
    if (patch && Object.prototype.hasOwnProperty.call(patch, "mttOn")) state.mttOn = Boolean(patch.mttOn);
    writeState(state);
    return publicView(state);
  });
}

async function applySnapshot(tables, picks) {
  return locked(async () => {
    const state = readState();
    const result = plan(state, tables, picks);
    const sent = { cash: 0, mtt: 0 };
    let cashOk = true;
    let mttOk = true;
    if (state.seededCash && state.cashOn) {
      const messages = [...newCashText(result.cashFresh), ...seatText(result.seatChanges)];
      if (messages.length) {
        try {
          await sendMessages("cash", messages);
          state.lastCashAt = Date.now();
          state.lastCashCount = result.cashFresh.length + result.seatChanges.length;
          sent.cash = state.lastCashCount;
        } catch (err) {
          cashOk = false;
          console.log(`[tg] кэш не ушёл: ${err && err.message ? err.message : err}`);
        }
      }
    }
    if (state.seededMtt && state.mttOn && result.mttFresh.length) {
      try {
        await sendMessages("mtt", newMttText(result.mttFresh));
        state.lastMttAt = Date.now();
        state.lastMttCount = result.mttFresh.length;
        sent.mtt = result.mttFresh.length;
      } catch (err) {
        mttOk = false;
        console.log(`[tg] mtt не ушёл: ${err && err.message ? err.message : err}`);
      }
    }
    state.cashRows = result.cashRows;
    state.mttRows = result.mttRows;
    state.cashError = !cashOk;
    state.mttError = !mttOk;
    if (cashOk) {
      state.seenCash = result.nextCash;
      state.seededCash = true;
    }
    if (mttOk) {
      state.seenMtt = result.nextMtt;
      state.seededMtt = true;
    }
    writeState(state);
    if (sent.cash) console.log(`[tg] кэш: ${sent.cash}`);
    if (sent.mtt) console.log(`[tg] mtt: ${sent.mtt}`);
    return { ...publicView(state), sent };
  });
}

function chatOk(access, incoming) {
  return String(incoming || "") === String(access.chatId);
}

async function answer(token, id, text) {
  try {
    await tgCall(token, "answerCallbackQuery", { callback_query_id: id, text: text || "Ок" });
  } catch {
    // The button still gets the message below.
  }
}

async function onUpdate(kind, update) {
  const access = creds(kind);
  const query = update && update.callback_query;
  if (!access || !query) return;
  const from = query.message && query.message.chat && query.message.chat.id;
  if (!chatOk(access, from)) {
    await answer(access.token, query.id, "Нет доступа");
    return;
  }
  const data = String(query.data || "");
  if (data !== "parser_cash" && data !== "parser_mtt") {
    await answer(access.token, query.id, "Ок");
    return;
  }
  await answer(access.token, query.id, "Смотрю лобби");
  const state = readState();
  const text = data === "parser_cash" ? cashNowText(state.cashRows || []) : mttNowText(state.mttRows || []);
  await tgCall(access.token, "sendMessage", {
    chat_id: access.chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true,
    reply_markup: keyboard(data === "parser_cash" ? "cash" : "mtt"),
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function poll(kind) {
  let offset = 0;
  for (;;) {
    const access = creds(kind);
    const state = readState();
    const enabled = kind === "cash" ? state.cashOn : state.mttOn;
    if (!access || !enabled) {
      await sleep(4000);
      continue;
    }
    try {
      const updates = await tgCall(access.token, "getUpdates", {
        offset,
        timeout: 25,
        allowed_updates: ["callback_query"],
      }, 35000);
      if (state.listen[kind] === false) {
        const next = readState();
        next.listen[kind] = true;
        writeState(next);
      }
      for (const update of updates || []) {
        offset = Math.max(offset, (update.update_id || 0) + 1);
        try {
          await onUpdate(kind, update);
        } catch (err) {
          console.log(`[tg] кнопка ${kind}: ${err && err.message ? err.message : err}`);
        }
      }
    } catch (err) {
      if (err && err.code === 409) {
        const next = readState();
        if (next.listen[kind] !== false) {
          next.listen[kind] = false;
          writeState(next);
          console.log(`[tg] ${kind}: кнопки слушает другое окно, сообщения всё равно уходят`);
        }
        await sleep(60000);
        continue;
      }
      await sleep(3000);
    }
  }
}

async function welcome(kind) {
  return locked(async () => {
    const state = readState();
    const enabled = kind === "cash" ? state.cashOn : state.mttOn;
    if (!enabled || state.welcomed[kind] || !creds(kind)) return;
    const text = kind === "cash"
      ? "🟢 <b>Bros · кэш</b>\nСюда придёт стол, когда за ним наберётся порог игроков.\nКнопка показывает кэш, который сейчас отмечен."
      : "🎯 <b>Bros · MTT</b>\nСюда придёт турнир, как только он появится в отмеченном клубе.\nКнопка показывает турниры, которые сейчас отмечены.";
    await sendMessages(kind, [text]);
    const next = readState();
    next.welcomed[kind] = true;
    writeState(next);
  });
}

function startLoops() {
  poll("cash").catch((err) => console.log(`[tg] poll cash: ${err && err.message ? err.message : err}`));
  poll("mtt").catch((err) => console.log(`[tg] poll mtt: ${err && err.message ? err.message : err}`));
  setTimeout(() => {
    welcome("cash").catch(() => {});
    welcome("mtt").catch(() => {});
  }, 4000);
}

async function sendTest(kind) {
  if (kind !== "cash" && kind !== "mtt") return { ok: false, error: "Неизвестный канал" };
  if (!creds(kind)) return { ok: false, error: kind === "cash" ? "Чат кэша не найден" : "Чат MTT не найден" };
  const need = clampPlayers(readState().alertPlayers);
  const text = kind === "cash"
    ? `✅ <b>Проверка · кэш</b>\n${clock()}\nЧат Bros Cash на связи. Сообщения доходят.\nАлерт уйдёт, когда за столом будет ${need} или больше.`
    : `✅ <b>Проверка · MTT</b>\n${clock()}\nЧат Bros MTT на связи. Сообщения доходят.\nНовый турнир придёт, как только появится в отмеченном клубе.`;
  try {
    await sendMessages(kind, [text]);
  } catch {
    return { ok: false, error: "Telegram не принял сообщение" };
  }
  console.log(`[tg] проверка ${kind}: ушло`);
  return { ok: true, kind };
}

module.exports = { publicView, updateSettings, applySnapshot, plan, startLoops, readState, sendTest };
