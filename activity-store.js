"use strict";

const fs = require("fs");
const periods = require("./activity-period");
const path = require("path");
const { DatabaseSync } = require("node:sqlite");
const { classify, stakeOf, cleanId } = require("./parser");
const { superIdOf } = require("./seating");

const MSK_MS = 3 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RAW_KEEP_MS = 7 * DAY_MS;
const HOUR_KEEP_MS = 60 * DAY_MS;
const GAME_ORDER = ["NLH", "PLO4", "PLO5", "PLO6", "OFC", "Short Deck"];

let shared = null;
let queue = [];
let writing = false;
let lastPrune = 0;

function hourKey(at) {
  return Math.floor((at + MSK_MS) / HOUR_MS) * HOUR_MS - MSK_MS;
}

function pad(value) {
  return String(value).padStart(2, "0");
}

function clock(at, offsetMin) {
  return new Date(at + offsetMin * 60000);
}

function hourLabel(at, offsetMin) {
  return pad(clock(at, offsetMin).getUTCHours());
}

function dateLabel(at) {
  const clockAt = clock(at, 180);
  return `${pad(clockAt.getUTCDate())}.${pad(clockAt.getUTCMonth() + 1)}.${clockAt.getUTCFullYear()}`;
}

function timeLabel(at) {
  const clockAt = clock(at, 180);
  return `${pad(clockAt.getUTCHours())}:${pad(clockAt.getUTCMinutes())}`;
}

function gameKey(table, info) {
  const src = `${table.gameType || ""} ${table.tableName || ""}`.toUpperCase();
  if (/SHORT|SHORTDECK|6\+/.test(src)) return "Short Deck";
  if (info.size === "PLO6") return "PLO6";
  if (info.size === "PLO5") return "PLO5";
  if (info.size === "PLO" || info.family === "PLO") return "PLO4";
  if (info.family === "OFC" || info.size === "OFC") return "OFC";
  if (info.family === "NLH" || info.size === "NLH") return "NLH";
  return "Другое";
}

function seated(table) {
  return Math.max(Number(table.playerCount) || 0, Number(table.livePlayersCount) || 0);
}

function addCount(bag, key, amount) {
  if (!key) return;
  bag[key] = (bag[key] || 0) + amount;
}

function buildSnapshots(app, tables, at) {
  const clubs = new Map();
  for (const table of tables || []) {
    const clubId = cleanId(table.club);
    if (!clubId) continue;
    const league = cleanId(table.league);
    const superId = superIdOf(league, table.superLeague) || "";
    const info = classify(table);
    let row = clubs.get(clubId);
    if (!row) {
      row = {
        at,
        hour: hourKey(at),
        app: String(app || ""),
        unionId: league,
        superId,
        clubId,
        cashTables: 0,
        players: 0,
        mttEntries: 0,
        games: {},
        limits: {},
        mtt: [],
      };
      clubs.set(clubId, row);
    }
    if (info.kind === "mtt") {
      row.mttEntries += Number(table.playerCount) || 0;
      if (row.mtt.length < 40) {
        row.mtt.push({
          name: String(table.tableName || table.tableId || "турнир").replace(/\s+/g, " ").trim().slice(0, 80),
          entries: Number(table.playerCount) || 0,
          stake: stakeOf(table),
        });
      }
      continue;
    }
    row.cashTables += 1;
    row.players += seated(table);
    addCount(row.games, gameKey(table, info), 1);
    addCount(row.limits, stakeOf(table), 1);
  }
  return [...clubs.values()];
}

function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE IF NOT EXISTS snap (
      at INTEGER NOT NULL,
      hour INTEGER NOT NULL,
      app TEXT NOT NULL,
      union_id TEXT NOT NULL,
      super_id TEXT NOT NULL,
      club_id TEXT NOT NULL,
      cash_tables INTEGER NOT NULL,
      players INTEGER NOT NULL,
      mtt_entries INTEGER NOT NULL,
      games TEXT NOT NULL,
      limits_json TEXT NOT NULL,
      mtt_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS snap_lookup ON snap(app, club_id, at);
    CREATE INDEX IF NOT EXISTS snap_union ON snap(app, union_id, at);
    CREATE INDEX IF NOT EXISTS snap_super ON snap(app, super_id, at);
    CREATE INDEX IF NOT EXISTS snap_at ON snap(at);
    CREATE INDEX IF NOT EXISTS snap_room_at ON snap(app, at);
    CREATE TABLE IF NOT EXISTS room_scan (
      app TEXT NOT NULL, at INTEGER NOT NULL, hour INTEGER NOT NULL,
      PRIMARY KEY (app, at)
    );
    CREATE INDEX IF NOT EXISTS scan_hour ON room_scan(app, hour, at);
    INSERT OR IGNORE INTO room_scan(app, at, hour)
      SELECT app, at, hour FROM snap WHERE NOT EXISTS (SELECT 1 FROM room_scan);
    CREATE TABLE IF NOT EXISTS hour_bucket (
      app TEXT NOT NULL,
      hour INTEGER NOT NULL,
      union_id TEXT NOT NULL,
      super_id TEXT NOT NULL,
      club_id TEXT NOT NULL,
      cash_last INTEGER NOT NULL,
      cash_max INTEGER NOT NULL,
      players_last INTEGER NOT NULL,
      players_max INTEGER NOT NULL,
      mtt_last INTEGER NOT NULL,
      mtt_max INTEGER NOT NULL,
      games TEXT NOT NULL,
      limits_json TEXT NOT NULL,
      samples INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (app, hour, club_id)
    );
    CREATE INDEX IF NOT EXISTS hour_union ON hour_bucket(app, union_id, hour);
    CREATE INDEX IF NOT EXISTS hour_super ON hour_bucket(app, super_id, hour);
    CREATE TABLE IF NOT EXISTS meta (
      app TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL
    );
  `);
  return db;
}

function recordSnapshots(db, snaps, emptyScan) {
  if (!snaps.length && !emptyScan) return;
  const scan = db.prepare("INSERT OR IGNORE INTO room_scan(app, at, hour) VALUES (?, ?, ?)");
  const insertSnap = db.prepare(`INSERT INTO snap (
    at, hour, app, union_id, super_id, club_id, cash_tables, players, mtt_entries, games, limits_json, mtt_json
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  const upsertHour = db.prepare(`INSERT INTO hour_bucket (
    app, hour, union_id, super_id, club_id, cash_last, cash_max, players_last, players_max, mtt_last, mtt_max, games, limits_json, samples, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  ON CONFLICT(app, hour, club_id) DO UPDATE SET
    union_id = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.union_id ELSE hour_bucket.union_id END,
    super_id = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.super_id ELSE hour_bucket.super_id END,
    cash_max = MAX(hour_bucket.cash_max, excluded.cash_max),
    players_max = MAX(hour_bucket.players_max, excluded.players_max),
    mtt_max = MAX(hour_bucket.mtt_max, excluded.mtt_max),
    cash_last = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.cash_last ELSE hour_bucket.cash_last END,
    players_last = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.players_last ELSE hour_bucket.players_last END,
    mtt_last = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.mtt_last ELSE hour_bucket.mtt_last END,
    games = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.games ELSE hour_bucket.games END,
    limits_json = CASE WHEN excluded.updated_at >= hour_bucket.updated_at THEN excluded.limits_json ELSE hour_bucket.limits_json END,
    samples = hour_bucket.samples + 1,
    updated_at = MAX(hour_bucket.updated_at, excluded.updated_at)`);
  const remember = db.prepare(`INSERT INTO meta (app, started_at) VALUES (?, ?) ON CONFLICT(app) DO NOTHING`);
  db.exec("BEGIN");
  try {
    // A successful room scan can contain no clubs. Keep its timestamp too.
    const times = new Map();
    for (const row of snaps.length ? snaps : [emptyScan]) times.set(row.app + ":" + row.at, row);
    for (const row of times.values()) {
      scan.run(row.app, row.at, hourKey(row.at));
      remember.run(row.app, row.at);
    }
    for (const row of snaps) {
      const games = JSON.stringify(row.games || {});
      const limits = JSON.stringify(row.limits || {});
      const mtt = JSON.stringify(row.mtt || []);
      insertSnap.run(row.at, row.hour, row.app, row.unionId || "", row.superId || "", row.clubId, row.cashTables, row.players, row.mttEntries, games, limits, mtt);
      upsertHour.run(row.app, row.hour, row.unionId || "", row.superId || "", row.clubId, row.cashTables, row.cashTables, row.players, row.players, row.mttEntries, row.mttEntries, games, limits, row.at);
    }
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* already closed */ }
    throw err;
  }
}

function prune(db, now) {
  db.prepare("DELETE FROM room_scan WHERE hour < ?").run(hourKey(now - HOUR_KEEP_MS));
  db.prepare("DELETE FROM snap WHERE at < ?").run(now - RAW_KEEP_MS);
  db.prepare("DELETE FROM hour_bucket WHERE hour < ?").run(hourKey(now - HOUR_KEEP_MS));
}

function scopeSql(scope) {
  if (scope === "union") return "union_id = ?";
  if (scope === "super") return "super_id = ?";
  if (scope === "club") return "club_id = ?";
  return "1 = 1";
}

function scopeArgs(app, scope, id) {
  if (scope === "room") return [app];
  return [app, String(id || "")];
}

function parseJson(text) {
  try {
    const value = JSON.parse(text || "{}");
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

function sumBags(rows, field) {
  const bag = {};
  for (const row of rows) addCountMap(bag, parseJson(row[field]));
  return bag;
}

function addCountMap(target, extra) {
  for (const [key, value] of Object.entries(extra || {})) addCount(target, key, Number(value) || 0);
}

function topParts(bag, limit) {
  const rows = Object.entries(bag).filter(([, value]) => value > 0).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ru"));
  const head = rows.slice(0, limit);
  const rest = rows.slice(limit).reduce((sum, [, value]) => sum + value, 0);
  if (rest > 0) head.push(["прочие", rest]);
  return head.map(([label, value]) => ({ label, value }));
}

function orderedGames(bag) {
  const rows = Object.entries(bag).filter(([, value]) => value > 0);
  rows.sort((a, b) => {
    const ai = GAME_ORDER.indexOf(a[0]);
    const bi = GAME_ORDER.indexOf(b[0]);
    if (ai !== -1 || bi !== -1) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    return b[1] - a[1];
  });
  const total = rows.reduce((sum, [, value]) => sum + value, 0);
  return rows.map(([label, value]) => ({ label, value, share: total ? Math.round((value / total) * 1000) / 10 : 0 }));
}

function fillHours(from, to, byHour) {
  const out = [];
  for (let t = from; t <= to; t += HOUR_MS) {
    const row = byHour.get(t);
    out.push(row ? { t, cash: row.cash, players: row.players, mtt: row.mtt, cashMax: row.cashMax, playersMax: row.playersMax, limits: row.limits } : { t, cash: null, players: null, mtt: null, cashMax: null, playersMax: null, limits: null });
  }
  return out;
}

function average(rows, field) {
  const ready = rows.filter((row) => row[field] != null);
  if (!ready.length) return null;
  return ready.reduce((sum, row) => sum + row[field], 0) / ready.length;
}

function trendOf(recent, previous) {
  if (recent == null || previous == null) return null;
  if (previous === 0) return recent === 0 ? 0 : null;
  return (recent - previous) / previous;
}

function badgeOf(trend) {
  if (trend == null) return null;
  if (trend > 0.1) return "растёт";
  if (trend < -0.1) return "падает";
  return "стабилен";
}

function heatOf(byHour) {
  const cells = new Map();
  for (const [hour, row] of byHour) {
    if (row.cash == null) continue;
    const when = clock(hour, 180);
    const dow = (when.getUTCDay() + 6) % 7;
    const hod = when.getUTCHours();
    const key = `${dow}:${hod}`;
    const cell = cells.get(key) || { dow, hour: hod, sum: 0, n: 0 };
    cell.sum += row.cash;
    cell.n += 1;
    cells.set(key, cell);
  }
  return [...cells.values()].map((cell) => ({ dow: cell.dow, hour: cell.hour, value: Math.round((cell.sum / cell.n) * 10) / 10 }));
}

function queryActivity(db, opts) {
  const app = String(opts.app || "");
  const scope = opts.scope || "room";
  const now = Number(opts.now) || Date.now();
  const where = `app = ? AND ${scopeSql(scope)}`;
  const args = scopeArgs(app, scope, opts.id);
  const started = db.prepare("SELECT MIN(started_at) AS started_at FROM meta WHERE app = ?").get(app);
  const latestAt = db.prepare("SELECT MAX(at) AS at FROM room_scan WHERE app = ? AND at BETWEEN ? AND ?")
    .get(app, now - RAW_KEEP_MS, now).at;
  const latest = latestAt != null ? db.prepare(`SELECT club_id, cash_tables, players, mtt_entries, games, limits_json, mtt_json FROM snap WHERE ${where} AND at = ?`).all(...args, latestAt) : [];
  const from = hourKey(now - HOUR_KEEP_MS);
  const dayStart = hourKey(now) - clock(hourKey(now), 180).getUTCHours() * HOUR_MS;
  const scans = db.prepare("SELECT hour, MAX(at) AS at FROM room_scan WHERE app = ? AND hour >= ? AND at <= ? GROUP BY hour").all(app, from, now);
  const hours = db.prepare(`SELECT hour, updated_at, cash_last, cash_max, players_last, players_max, mtt_last, games, limits_json FROM hour_bucket WHERE ${where} AND hour BETWEEN ? AND ?`).all(...args, from, hourKey(now));
  const byHour = new Map();
  function bucket(at) {
    return { at, cash: 0, players: 0, mtt: 0, cashMax: null, playersMax: null, games: {}, limits: {} };
  }
  // Older databases have only per-club hourly records beyond raw retention.
  const firstHour = scope === "room" ? from : hours.reduce((start, row) => Math.min(start, row.hour), Infinity);
  for (const row of scans) if (row.hour >= firstHour) byHour.set(row.hour, bucket(row.at));
  for (const row of hours) {
    if (!byHour.has(row.hour)) byHour.set(row.hour, bucket(null));
    const point = byHour.get(row.hour);
    if (scope === "club") {
      point.cashMax = row.cash_max;
      point.playersMax = row.players_max;
    }
    if (point.at != null && point.at !== row.updated_at) continue;
    point.cash += row.cash_last;
    point.players += row.players_last;
    point.mtt += row.mtt_last;
    addCountMap(point.limits, parseJson(row.limits_json));
    addCountMap(point.games, parseJson(row.games));
  }
  // Peak of simultaneous totals, never a sum of unrelated club peaks.
  const totals = db.prepare(`SELECT hour, at, SUM(cash_tables) AS cash, SUM(players) AS players
    FROM snap WHERE ${where} AND at BETWEEN ? AND ? GROUP BY hour, at ORDER BY at`).all(...args, now - RAW_KEEP_MS, now);
  for (const row of totals) {
    const point = byHour.get(row.hour);
    if (!point) continue;
    if (point.peakAt == null || row.cash > point.cashMax) {
      point.peakAt = row.at;
      point.cashMax = row.cash;
    }
    point.playersMax = Math.max(point.playersMax || 0, row.players);
  }
  for (const [hour, point] of byHour) {
    if (hour >= now - RAW_KEEP_MS && point.cashMax == null) {
      point.cashMax = point.playersMax = 0;
      point.peakAt = point.at;
    }
  }
  const day = fillHours(dayStart, hourKey(now), byHour);
  const week = fillHours(hourKey(now) - 7 * DAY_MS + HOUR_MS, hourKey(now), byHour);
  const recentAvg = average(week.filter((row) => row.t >= now - 7 * DAY_MS), "cash");
  const previous = fillHours(hourKey(now) - 14 * DAY_MS + HOUR_MS, hourKey(now) - 7 * DAY_MS, byHour);
  const previousAvg = average(previous, "cash");
  const trend = trendOf(recentAvg, previousAvg);
  const knownHours = [...byHour.keys()];
  const todayRows = day.filter((row) => row.cashMax != null);
  let peak = null;
  let peakAt = null;
  for (const row of todayRows) {
    if (peak == null || row.cashMax > peak) {
      peak = row.cashMax;
      peakAt = byHour.get(row.t).peakAt ?? row.t;
    }
  }
  const tablesNow = latest.reduce((sum, row) => sum + row.cash_tables, 0);
  const playersNow = latest.reduce((sum, row) => sum + row.players, 0);
  const games = orderedGames(sumBags(latest, "games"));
  const limitsNow = topParts(sumBags(latest, "limits_json"), 8);
  const mtt = [];
  for (const row of latest) {
    const list = parseJson(row.mtt_json);
    if (Array.isArray(list)) mtt.push(...list);
  }
  const playerWeek = week.map((row) => ({ t: row.t, value: row.players }));
  const playerPrev = previous.map((row) => ({ t: row.t + 7 * DAY_MS, value: row.players }));
  const observedPeaks = week.map((row) => row.playersMax).filter((value) => value != null);
  const playerValues = playerWeek.map((row) => row.value).filter((value) => value != null);
  return {
    ok: true,
    scope,
    startedAt: started && started.started_at ? started.started_at : (knownHours.length ? Math.min(...knownHours) : null),
    enough: knownHours.length >= 2,
    uniquePlayers: false,
    asOf: now,
    history: [...byHour].sort(([a], [b]) => a - b).map(([t, point]) => ({ t, ...point })),
    scannedAt: latestAt,
    now: {
      tables: latestAt != null ? tablesNow : null,
      players: latestAt != null ? playersNow : null,
      avgTable: tablesNow > 0 ? Math.round((playersNow / tablesNow) * 10) / 10 : null,
    },
    peak: peak == null ? null : { tables: peak, at: peakAt },
    trend,
    badge: badgeOf(trend),
    day,
    week,
    limitsNow,
    limitHours: day.map((row) => ({ t: row.t, parts: row.limits ? topParts(row.limits, 6) : null })),
    games,
    players: {
      peak: observedPeaks.length ? Math.max(...observedPeaks) : null,
      avg: playerValues.length ? Math.round(average(playerWeek, "value")) : null,
      week: playerWeek,
      previous: playerPrev,
    },
    heat: heatOf(byHour),
    mtt: mtt.slice(0, 50).map((row) => ({
      name: row.name || "турнир",
      entries: Number.isFinite(Number(row.entries)) ? Number(row.entries) : null,
      stake: row.stake || "",
      start: null,
      guarantee: null,
      overlay: null,
    })),
    clubCount: new Set(latest.map((row) => row.club_id)).size,
  };
}

function escHtml(value) {
  return String(value || "").replace(/[&<>]/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[ch]));
}

function renderExportHtml(view, title, options = {}) {
  const start = Number(options.start);
  const range = options.range === "week" ? "week" : "day";
  const p = periods.build(view, { range, day: start, week: start });
  const tournamentHtml = p.tours ? '<h2>MTT · Xpoker</h2><p>Турниры · '+p.tours.rows.length+' &nbsp; С пиком · '+p.tours.active+' &nbsp; Входы в них · '+(p.tours.active?p.tours.activeEntries:"—")+' &nbsp; Сумма пиков · '+(p.tours.peaks??"—")+' &nbsp; Всего входов · '+(p.tours.entries??"—")+'</p>'+
    '<p>Пик одновременно играющих по снимкам. Входы по последнему счётчику каждого ID за период. Прочерк в пике означает отсутствие наблюдений активной игры.</p>'+periods.tournamentTable(p.tours)+'<h2>По часам</h2>' : "";
  const rows = p.points.filter((r) => r.t <= Math.max(view.asOf,view.xp?.last||0)).map((r) =>
    "<tr><td>" + dateLabel(r.t) + " " + timeLabel(r.t) + "</td><td>" + (r.cash ?? "—") +
    "</td><td>" + (r.players ?? "—") + "</td><td>" + (r.mtt ?? "—") + "</td></tr>").join("");
  const safe = escHtml(title);
  return `<!DOCTYPE html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${safe}</title>
<style>body{font:14px/1.5 Segoe UI,sans-serif;background:#0b1324;color:#f1f5f9;margin:24px auto;padding:0 12px;max-width:960px}table{width:100%;border-collapse:collapse}td,th{padding:8px;text-align:right;border-bottom:1px solid #283856}td:first-child,th:first-child{text-align:left}th{background:#16243b;position:sticky;top:0}small{display:block;color:#b4c3df}p{color:#b4c3df}</style>
</head><body><h1>${safe}</h1><h2>${p.title}</h2>${tournamentHtml}<p>Часов ${p.tours ? "кэша " : ""}с данными · ${p.stats.count}. Показан последний снимок каждого часа по Москве. Прочерк означает отсутствие данных.</p>
<table><thead><tr><th>Дата и час</th><th>Кэш-столы</th><th>Игроки</th><th>Входы в МТТ</th></tr></thead><tbody>${rows}</tbody></table></body></html>`;
}

function noteActivity(app, tables, at = Date.now()) {
  let snaps = [];
  try {
    snaps = buildSnapshots(app, tables, at);
  } catch (err) {
    console.error("[activity] " + (err && err.message ? err.message : String(err)));
    return;
  }
  if (!shared) return;
  queue.push({ snaps, app, at });
  if (writing) return;
  writing = true;
  setImmediate(flush);
}

function flush() {
  const batch = queue.splice(0);
  const db = shared;
  try {
    for (const item of batch) recordSnapshots(db, item.snaps, item);
    const now = Date.now();
    if (now - lastPrune > HOUR_MS) {
      prune(db, now);
      lastPrune = now;
    }
  } catch (err) {
    console.error("[activity] " + (err && err.message ? err.message : String(err)));
  } finally {
    writing = false;
    if (queue.length) {
      writing = true;
      setImmediate(flush);
    }
  }
}

function bind(file) {
  shared = openDb(file);
  return shared;
}

module.exports = {
  MSK_MS,
  HOUR_MS,
  RAW_KEEP_MS,
  HOUR_KEEP_MS,
  hourKey,
  dateLabel,
  timeLabel,
  hourLabel,
  buildSnapshots,
  openDb,
  recordSnapshots,
  prune,
  queryActivity,
  trendOf,
  badgeOf,
  noteActivity,
  bind,
  renderExportHtml,
  shutdown() {
    if (!shared) return;
    if (queue.length) flush();
    shared.close();
    shared = null;
  },
  readShared(opts) {
    if (!shared) return { ok: false, error: "База активности не открыта" };
    return queryActivity(shared, opts);
  },
};
