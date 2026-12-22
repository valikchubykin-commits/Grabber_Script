"use strict";

const { readObject, writeAtomic } = require("./state-files");
const path = require("path");
const { classify, stakeOf, cleanId } = require("./parser");
const { superIdOf, superTitle, unionTitle, roomByApp } = require("./seating");

const ROOT = __dirname;
const REPORT_DIR = path.join(ROOT, "output", "reports");
const EXPORT_DIR = path.join(ROOT, "Выгрузка");
const SHIFT = 3 * 60 * 60 * 1000;
const KEEP_MS = 30 * 24 * 60 * 60 * 1000;

function pad(value) {
  return String(value).padStart(2, "0");
}

function hourOf(now) {
  const aligned = Math.floor((now + SHIFT) / 3600000) * 3600000;
  const clock = new Date(aligned);
  return {
    key: aligned - SHIFT,
    date: `${pad(clock.getUTCDate())}.${pad(clock.getUTCMonth() + 1)}`,
    label: `${pad(clock.getUTCHours())}:00`,
  };
}

function stampText(now) {
  const clock = new Date(now + SHIFT);
  return `${pad(clock.getUTCDate())}.${pad(clock.getUTCMonth() + 1)} ${pad(clock.getUTCHours())}:${pad(clock.getUTCMinutes())}`;
}

function storePath(app) {
  return path.join(REPORT_DIR, `${app}.json`);
}

function exportName(app) {
  const room = roomByApp(String(app || ""));
  const raw = (room && room.name) || String(app || "room");
  return raw.replace(/[<>:"/\\|?*]/g, "").trim() || "room";
}

function pagePath(app) {
  return path.join(EXPORT_DIR, `${exportName(app)}.html`);
}

function readStore(app) {
  const raw = readObject(storePath(app), { app, room: "", updatedAt: 0, clubs: {} });
  if (!raw.clubs || typeof raw.clubs !== "object" || Array.isArray(raw.clubs)) {
    throw new Error("Некорректная история отчёта " + app);
  }
  return raw;
}

function rowLabel(table) {
  const info = classify(table);
  if (info.kind === "mtt") {
    const name = String(table.tableName || "турнир").replace(/\s+/g, " ").trim().slice(0, 42);
    return `MTT ${info.size || "NLH"} ${name}`;
  }
  const head = info.family === "OFC" ? "OFC" : (info.size || info.family || "NLH");
  return `${head} ${stakeOf(table)}`.trim();
}

function pickedIds(picks) {
  const ids = new Set();
  for (const [id, value] of Object.entries(picks || {})) {
    if (value && (value.cash || value.mtt)) ids.add(String(id));
  }
  return ids;
}

function captureTables(app, roomName, tables, picks, back) {
  const ids = pickedIds(picks);
  const now = Date.now();
  const hour = hourOf(now);
  const store = readStore(app);
  store.app = app;
  store.room = roomName || store.room || app;
  store.updatedAt = now;
  store.picks = picks || {};
  const seen = new Map();
  for (const table of tables || []) {
    const info = classify(table);
    const clubId = cleanId(table.club);
    if (!clubId || !ids.has(clubId)) continue;
    const pick = picks[clubId] || {};
    if (info.kind === "mtt" ? !pick.mtt : !pick.cash) continue;
    const league = cleanId(table.league);
    const superId = superIdOf(league, table.superLeague);
    const snap = seen.get(clubId) || {
      id: clubId,
      unionId: league,
      unionName: unionTitle(league),
      superId: superId || "",
      superName: superTitle(superId),
      rows: {},
    };
    const row = rowLabel(table);
    const prev = snap.rows[row] || [0, 0];
    snap.rows[row] = [prev[0] + (Number(table.playerCount) || 0), prev[1] + 1];
    seen.set(clubId, snap);
  }
  for (const [clubId, snap] of seen) {
    const club = store.clubs[clubId] || {
      id: clubId,
      name: `Клуб ${clubId}`,
      unionId: snap.unionId,
      unionName: snap.unionName,
      superId: snap.superId,
      superName: snap.superName,
      hours: {},
      latest: {},
    };
    club.unionId = snap.unionId;
    club.unionName = snap.unionName;
    club.superId = snap.superId;
    club.superName = snap.superName;
    club.latest = snap.rows;
    const hourKey = String(hour.key);
    const hourRows = club.hours[hourKey] || {};
    for (const [row, value] of Object.entries(snap.rows)) {
      const prev = hourRows[row];
      if (!prev || value[0] > prev[0] || (value[0] === prev[0] && value[1] > prev[1])) hourRows[row] = value.slice();
    }
    // Per-limit maxima alone cannot reconstruct simultaneous family totals.
    const totals = {};
    for (const [label, value] of Object.entries(snap.rows)) {
      addRows(totals, { [familyOf(label)]: value });
    }
    if (!club.samples) club.samples = {};
    club.samples[now] = totals;
    club.hours[hourKey] = hourRows;
    store.clubs[clubId] = club;
  }
  for (const id of Object.keys(store.clubs)) {
    if (seen.has(id)) continue;
    store.clubs[id].latest = {};
  }
  const oldest = hourOf(now - KEEP_MS).key;
  for (const club of Object.values(store.clubs)) {
    for (const key of Object.keys(club.samples || {})) {
      if (Number(key) < oldest) delete club.samples[key];
    }
    for (const key of Object.keys(club.hours || {})) {
      if (Number(key) < oldest) delete club.hours[key];
    }
  }
  writeAtomic(storePath(app), JSON.stringify(store));
  writeAtomic(pagePath(app), renderPage(store, { back: back || "" }));
  return store;
}

function stakeRank(stake) {
  const match = String(stake).match(/(\d+(?:\.\d+)?)/g);
  if (!match) return 0;
  return Number(match[match.length - 1]);
}

function familyOf(row) {
  const head = String(row || "").split(" ")[0];
  if (head === "OFC") return "OFC";
  if (head === "MTT") return "MTT";
  if (head === "PLO" || head === "PLO5" || head === "PLO6") return "PLO";
  return "NLH";
}

function sizeOf(row) {
  const head = String(row || "").split(" ")[0];
  if (head === "MTT") return String(row).split(" ")[1] || "MTT";
  if (head === "PLO" || head === "PLO5" || head === "PLO6" || head === "OFC" || head === "NLH") return head;
  return "NLH";
}

function stakeText(row) {
  const parts = String(row || "").split(" ");
  if (parts[0] === "MTT") return parts.slice(2).join(" ") || parts.slice(1).join(" ");
  return parts.slice(1).join(" ") || parts[0];
}

function stakesFrom(rows) {
  return Object.entries(rows || {})
    .map(([row, value]) => ({
      row,
      stake: stakeText(row),
      players: value[0] || 0,
      tables: value[1] || 0,
      family: familyOf(row),
      size: sizeOf(row),
    }))
    .sort((a, b) => stakeRank(b.stake) - stakeRank(a.stake) || a.stake.localeCompare(b.stake, "ru"));
}

function familiesFrom(rows) {
  const stakes = stakesFrom(rows);
  const order = ["NLH", "PLO", "OFC", "MTT"];
  const families = [];
  for (const id of order) {
    const own = stakes.filter((item) => item.family === id);
    if (!own.length) continue;
    const sizes = [];
    for (const item of own) {
      if (!sizes.includes(item.size)) sizes.push(item.size);
    }
    families.push({
      id,
      title: id,
      open: id === "NLH" || id === "PLO",
      stakes: own.map(({ stake, players, tables }) => ({ stake, players, tables })),
      groups: sizes.map((size) => ({
        title: size,
        stakes: own.filter((item) => item.size === size).map(({ stake, players, tables }) => ({ stake, players, tables })),
      })),
    });
  }
  return families;
}

function addRows(target, rows) {
  for (const [row, value] of Object.entries(rows || {})) {
    const prev = target[row] || [0, 0];
    target[row] = [prev[0] + (value[0] || 0), prev[1] + (value[1] || 0)];
  }
}

function heatFrom(hoursMap, samples) {
  const peaks = {};
  for (const [at, totals] of Object.entries(samples)) {
    const hour = hourOf(Number(at)).key;
    const bucket = peaks[hour] || (peaks[hour] = {});
    for (const [family, [players, tables]] of Object.entries(totals)) {
      const prev = bucket[family];
      if (!prev || players > prev.players || (players === prev.players && tables > prev.tables)) {
        bucket[family] = { players, tables, time: stampText(Number(at)).slice(-5) };
      }
    }
  }
  const keys = Object.keys(hoursMap).map(Number).filter((key) => Number.isFinite(key)).sort((a, b) => a - b);
  const names = new Set();
  for (const key of keys) {
    for (const row of Object.keys(hoursMap[String(key)] || {})) names.add(row);
  }
  const rows = [...names].sort((a, b) => familyOf(a).localeCompare(familyOf(b)) || sizeOf(a).localeCompare(sizeOf(b)) || stakeRank(stakeText(b)) - stakeRank(stakeText(a)) || a.localeCompare(b, "ru"));
  let max = 1;
  const values = rows.map((row) => keys.map((key) => {
    const value = (hoursMap[String(key)] || {})[row] || null;
    if (value && value[0] > max) max = value[0];
    return value;
  }));
  return {
    hours: keys.map((key) => {
      const clock = new Date(key + SHIFT);
      return {
        key,
        peaks: peaks[key] || {},
        date: `${pad(clock.getUTCDate())}.${pad(clock.getUTCMonth() + 1)}`,
        label: `${pad(clock.getUTCHours())}:00`,
      };
    }),
    rows,
    values,
    max,
  };
}

function selectedRows(rows, pick) {
  if (!pick) return rows;
  return Object.fromEntries(Object.entries(rows || {}).filter(([label]) => (label === "MTT" || label.startsWith("MTT ")) ? pick.mtt : pick.cash));
}

function viewFrom(store, picks = store.picks) {
  const groups = new Map();
  for (const club of Object.values(store.clubs || {})) {
    const pick = picks && picks[club.id];
    if (picks && !(pick && (pick.cash || pick.mtt))) continue;
    const key = club.unionId ? `u:${club.unionId}` : `c:${club.id}`;
    if (!groups.has(key)) {
      groups.set(key, {
        solo: !club.unionId,
        kicker: club.superName || (club.unionId ? "Союз" : "Клуб"),
        label: club.unionId ? club.unionName : club.name,
        members: [],
        samples: {},
        latest: {},
        hours: {},
      });
    }
    const group = groups.get(key);
    group.members.push(club.name);
    addRows(group.latest, selectedRows(club.latest, pick));
    for (const [at, totals] of Object.entries(club.samples || {})) {
      if (!group.samples[at]) group.samples[at] = {};
      addRows(group.samples[at], selectedRows(totals, pick));
    }
    for (const [hour, rows] of Object.entries(club.hours || {})) {
      if (!group.hours[hour]) group.hours[hour] = {};
      addRows(group.hours[hour], selectedRows(rows, pick));
    }
  }
  const places = [...groups.values()].map((group) => {
    const families = familiesFrom(group.latest);
    const players = families.reduce((sum, family) => sum + family.stakes.reduce((inner, stake) => inner + stake.players, 0), 0);
    const tables = families.reduce((sum, family) => sum + family.stakes.reduce((inner, stake) => inner + stake.tables, 0), 0);
    return {
      solo: group.solo,
      kicker: group.kicker,
      label: group.label,
      members: group.members,
      players,
      tables,
      families,
      heat: heatFrom(group.hours, group.samples),
    };
  });
  places.sort((a, b) => Number(a.solo) - Number(b.solo) || a.label.localeCompare(b.label, "ru"));
  return {
    room: store.room || store.app || "Отчёт",
    scannedAt: store.updatedAt ? stampText(store.updatedAt) : "",
    fileName: `${exportName(store.app)}.html`,
    places,
  };
}

function renderPage(store, meta) {
  const view = viewFrom(store, meta && meta.picks);
  const back = meta && meta.back ? meta.back : "";
  const data = JSON.stringify(view).replace(/</g, "\\u003c");
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(view.room)} · лимиты</title>
<script>
try {
  var savedTheme = localStorage.getItem("bros-theme");
  if (savedTheme === "light" || savedTheme === "dark") document.documentElement.setAttribute("data-theme", savedTheme);
} catch (e) {}
</script>
<style>
:root {
  --bg: #f6f5f1;
  --card: #ffffff;
  --card-solid: #ffffff;
  --ink: #1c1915;
  --muted: #6f675e;
  --line: rgba(28, 25, 21, 0.08);
  --track: #ece7df;
  --dialog: #fffcf8;
  --hover: rgba(28, 25, 21, 0.05);
  --none: rgba(28, 25, 21, 0.04);
  --zero: rgba(28, 25, 21, 0.08);
  --nlh: #8d5e0b;
  --plo: #5a46c4;
  --ofc: #0b7a66;
  --mtt: #b4234a;
  --glow-a: rgba(141, 94, 11, 0.14);
  --glow-b: rgba(11, 122, 102, 0.1);
  --hot-ink: #1c1915;
  --shadow: 0 1px 3px rgba(16, 24, 40, 0.06);
}
:root[data-theme="dark"] {
  --bg: #12161e;
  --card: rgba(27, 34, 48, 0.92);
  --card-solid: #1b2230;
  --ink: #f4efe6;
  --muted: #9a9388;
  --line: rgba(244, 239, 230, 0.08);
  --track: #10141c;
  --dialog: #161c28;
  --hover: rgba(244, 239, 230, 0.05);
  --none: rgba(244, 239, 230, 0.03);
  --zero: rgba(244, 239, 230, 0.08);
  --nlh: #e2b15a;
  --plo: #a99bff;
  --ofc: #3ecfb2;
  --mtt: #f0a0a8;
  --glow-a: rgba(226, 177, 90, 0.18);
  --glow-b: rgba(62, 207, 178, 0.1);
  --hot-ink: #1a1408;
  --shadow: none;
}
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    --bg: #12161e;
    --card: rgba(27, 34, 48, 0.92);
    --card-solid: #1b2230;
    --ink: #f4efe6;
    --muted: #9a9388;
    --line: rgba(244, 239, 230, 0.08);
    --track: #10141c;
    --dialog: #161c28;
    --hover: rgba(244, 239, 230, 0.05);
    --none: rgba(244, 239, 230, 0.03);
    --zero: rgba(244, 239, 230, 0.08);
    --nlh: #e2b15a;
    --plo: #a99bff;
    --ofc: #3ecfb2;
    --mtt: #f0a0a8;
    --glow-a: rgba(226, 177, 90, 0.18);
    --glow-b: rgba(62, 207, 178, 0.1);
    --hot-ink: #1a1408;
    --shadow: none;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  min-height: 100vh;
  background:
    radial-gradient(1000px 420px at 0% -10%, var(--glow-a), transparent 60%),
    radial-gradient(800px 360px at 100% 0%, var(--glow-b), transparent 55%),
    var(--bg);
  color: var(--ink);
  font-family: "Segoe UI", sans-serif;
}
main { max-width: 1120px; margin: 0 auto; padding: 28px 20px 64px; }
.top { display: flex; justify-content: space-between; gap: 20px; align-items: flex-end; margin-bottom: 28px; }
.tools { display: flex; gap: 8px; align-items: center; flex: 0 0 auto; }
.tool { white-space: nowrap; }
.kicker { margin: 0 0 6px; color: var(--nlh); font-size: 12px; letter-spacing: 0.16em; text-transform: uppercase; }
h1 { margin: 0; font-size: 32px; font-weight: 650; letter-spacing: -0.03em; }
p.note { color: var(--muted); margin: 8px 0 0; line-height: 1.45; }
.tool {
  border: 1px solid var(--line);
  background: var(--card-solid);
  color: var(--ink);
  border-radius: 999px;
  padding: 8px 14px;
  cursor: pointer;
  font: inherit;
  text-decoration: none;
  box-shadow: var(--shadow);
}
#theme {
  position: relative;
  width: 68px;
  height: 36px;
  padding: 0;
  background: var(--track, #ece7df);
  color: inherit;
  transition: border-color 180ms ease, transform 160ms ease;
}
#theme:hover { border-color: var(--muted); }
#theme:active { transform: scale(0.97); }
#theme:focus-visible { outline: 2px solid var(--nlh); outline-offset: 3px; }
#theme .thumb {
  position: absolute;
  top: 3px;
  left: 3px;
  width: 28px;
  height: 28px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.14), 0 4px 10px rgba(16, 24, 40, 0.12);
  transition: transform 240ms cubic-bezier(0.22, 0.9, 0.28, 1);
}
#theme .icons {
  position: absolute;
  inset: 0;
  display: grid;
  grid-template-columns: 1fr 1fr;
  place-items: center;
  pointer-events: none;
}
#theme svg { width: 16px; height: 16px; display: block; }
#theme .sun { color: #d97706; }
#theme .moon { color: #9aa4b2; }
:root[data-theme="dark"] #theme { background: #10141c; }
:root[data-theme="dark"] #theme .thumb { transform: translateX(34px); }
:root[data-theme="dark"] #theme .sun { color: #9aa4b2; }
:root[data-theme="dark"] #theme .moon { color: #4f46e5; }
@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) #theme { background: #10141c; }
  :root:not([data-theme="light"]) #theme .thumb { transform: translateX(34px); }
  :root:not([data-theme="light"]) #theme .sun { color: #9aa4b2; }
  :root:not([data-theme="light"]) #theme .moon { color: #4f46e5; }
}
.club { margin: 0 0 22px; }
.club-head { margin: 0 0 12px; }
.members { margin: 8px 0 0; color: var(--muted); line-height: 1.45; }
.section-title { margin: 8px 0 14px; font-size: 13px; letter-spacing: 0.14em; text-transform: uppercase; color: var(--muted); }
.club h2 { margin: 0; font-size: 26px; font-weight: 650; letter-spacing: -0.03em; }
.charts { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; align-items: start; }
.chart {
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 18px;
  padding: 16px 16px 12px;
  box-shadow: inset 0 3px 0 var(--accent), var(--shadow);
  color: inherit;
  font: inherit;
  text-align: left;
  width: 100%;
}
button.chart { cursor: pointer; }
button.chart:hover { border-color: var(--accent); }
h3 { margin: 0 0 4px; font-size: 13px; letter-spacing: 0.12em; text-transform: uppercase; color: var(--accent, var(--nlh)); }
.hint { margin: 0 0 12px; color: var(--muted); font-size: 12px; }
.bar { display: grid; grid-template-columns: minmax(92px, 148px) 1fr 36px; align-items: center; gap: 10px; margin: 7px 0; }
.stake, .val { font-variant-numeric: tabular-nums; font-size: 13px; }
.stake { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.val { text-align: right; font-weight: 650; }
.track { height: 10px; background: var(--track); border-radius: 999px; overflow: hidden; }
.fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 55%, white), var(--accent)); }
.empty { color: var(--muted); margin: 8px 0 4px; }
dialog {
  width: min(920px, calc(100vw - 28px));
  max-height: min(86vh, 820px);
  overflow: auto;
  border: 1px solid var(--line);
  border-radius: 20px;
  padding: 18px 18px 22px;
  background: var(--dialog);
  color: var(--ink);
}
dialog::backdrop { background: rgba(8, 10, 14, 0.72); }
.dlg-head { display: flex; justify-content: space-between; gap: 12px; align-items: center; margin-bottom: 8px; }
.dlg-head h2 { margin: 0; font-size: 22px; }
.dlg-head button {
  border: 1px solid var(--line);
  background: transparent;
  color: var(--ink);
  border-radius: 999px;
  padding: 6px 12px;
  cursor: pointer;
  font: inherit;
}
.group { margin-top: 16px; padding-top: 8px; border-top: 1px solid var(--line); }
.group h4 { margin: 8px 0; font-size: 15px; }
.heat {
  margin-top: 10px;
  background: var(--card);
  border: 1px solid var(--line);
  border-radius: 18px;
  padding: 12px 14px 10px;
  box-shadow: var(--shadow);
}
.day-types { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
.day-type {
  border-radius: 14px;
  padding: 8px 8px 4px;
  background: color-mix(in srgb, var(--track) 65%, transparent);
  box-shadow: inset 0 3px 0 var(--accent);
}
.day-type h4 { margin: 2px 4px 6px; font-size: 12px; letter-spacing: 0.12em; text-transform: uppercase; color: var(--accent); }
.day-list { display: flex; flex-direction: column; gap: 2px; }
button.day-line {
  display: grid;
  grid-template-columns: 108px 1fr 52px 36px;
  align-items: center;
  gap: 10px;
  width: 100%;
  margin: 0;
  padding: 4px 4px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
button.day-line:hover { background: var(--hover); }
.day-date { font-size: 13px; font-weight: 650; font-variant-numeric: tabular-nums; }
.day-when { color: var(--muted); font-size: 12px; text-align: right; font-variant-numeric: tabular-nums; }
button.day-line .track { height: 8px; }
.heat-scroll { overflow-x: auto; padding-bottom: 4px; }
.heat-grid { display: grid; gap: 4px; width: max-content; min-width: 100%; }
.heat-hour, .heat-rowlabel { font-size: 12px; color: var(--muted); font-variant-numeric: tabular-nums; }
.heat-hour { text-align: center; align-self: end; }
.heat-rowlabel {
  position: sticky;
  left: 0;
  z-index: 1;
  background: var(--card-solid);
  display: flex;
  align-items: center;
  padding-right: 8px;
}
.heat-cell {
  min-width: 46px;
  height: 28px;
  border-radius: 6px;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
}
.heat-cell.none { background: var(--none); }
.heat-cell.zero { background: var(--zero); color: var(--muted); }
.heat-size { margin-top: 16px; }
.heat-size h4 { margin: 0 0 8px; font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); }
.heat-scale { display: flex; align-items: center; gap: 8px; margin-top: 12px; color: var(--muted); font-size: 12px; }
.heat-scale i { width: 72px; height: 8px; border-radius: 999px; background: linear-gradient(90deg, color-mix(in srgb, var(--accent) 28%, transparent), var(--accent)); display: block; }
#detail-body .heat-rowlabel { background: var(--dialog); }
@media (max-width: 720px) {
  .top { flex-direction: column; align-items: flex-start; }
  h1 { font-size: 26px; }
}
</style>
</head>
<body>
<main>
<header class="top">
  <div>
    <p class="kicker">${escapeHtml(view.room)}</p>
    ${meta && meta.warning ? '<p role="alert">' + escapeHtml(meta.warning) + '</p>' : ""}
    <h1>Сейчас на лимитах</h1>
    <p class="note">Часовой пояс: UTC+3. Сначала союз, внутри него лимиты. Число справа — сколько человек сидит, наведение — сколько столов. Нажми NLH или PLO, чтобы открыть типы. Ниже дни: полоска — пик игроков по одновременным снимкам, нажми день, чтобы открыть часы. Файл Выгрузка/${escapeHtml(view.fileName)} открывается и из папки. ${view.scannedAt ? "Последний снимок " + escapeHtml(view.scannedAt) + "." : "Снимков пока нет."}</p>
  </div>
  <div class="tools">
    <button class="tool" id="theme" type="button" aria-label="Переключить тему"><span class="thumb" aria-hidden="true"></span><span class="icons" aria-hidden="true"><svg class="sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4" fill="currentColor"></circle><g fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 2.5v2.2M12 19.3v2.2M4.2 4.2l1.6 1.6M18.2 18.2l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.2 19.8l1.6-1.6M18.2 5.8l1.6-1.6"></path></g></svg><svg class="moon" viewBox="0 0 24 24"><path fill="currentColor" d="M15.5 2.5a8.2 8.2 0 1 0 6 13.4A7.2 7.2 0 0 1 15.5 2.5z"></path></svg></span></button>
    <a class="tool" id="back-panel" href="${escapeHtml(back || "/")}">К клубам</a>
  </div>
</header>
<section id="clubs"></section>
</main>
<dialog id="detail">
  <div class="dlg-head">
    <h2 id="detail-title"></h2>
    <button type="button" id="detail-close">Закрыть</button>
  </div>
  <p class="note" id="detail-note"></p>
  <div id="detail-body"></div>
</dialog>
<script>
const REPORT = ${data};
const BACK = ${JSON.stringify(back || "")};
const root = document.getElementById("clubs");
const dialog = document.getElementById("detail");
const themeButton = document.getElementById("theme");
const backLink = document.getElementById("back-panel");
if (location.protocol === "file:") backLink.hidden = true;
else if (BACK) backLink.href = BACK;

function isDark() {
  const saved = document.documentElement.dataset.theme;
  if (saved === "dark" || saved === "light") return saved === "dark";
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function paintTheme() {
  const dark = isDark();
  themeButton.setAttribute("aria-label", dark ? "Включить светлую тему" : "Включить тёмную тему");
  themeButton.setAttribute("aria-pressed", dark ? "true" : "false");
}

function token(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function typeHex(family) {
  const map = { NLH: "--nlh", PLO: "--plo", OFC: "--ofc", MTT: "--mtt" };
  return token(map[family] || "--nlh");
}

function typeRgb(family) {
  const hex = typeHex(family).replace("#", "");
  const value = parseInt(hex, 16);
  if (!Number.isFinite(value)) return "226, 177, 90";
  return ((value >> 16) & 255) + ", " + ((value >> 8) & 255) + ", " + (value & 255);
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\\"": "&quot;", "'": "&#39;" }[ch]));
}

function bars(stakes, max) {
  if (!stakes.length) return '<p class="empty">Нет столов</p>';
  const top = max > 0 ? max : Math.max(...stakes.map((s) => s.players), 1);
  return stakes.map((s) => {
    const width = top > 0 ? (100 * s.players) / top : 0;
    const fill = width > 0 ? '<span class="fill" style="width:' + width.toFixed(1) + '%"></span>' : "";
    return '<div class="bar"><span class="stake">' + esc(s.stake) + '</span><span class="track">' + fill +
      '</span><span class="val" title="' + s.tables + ' столов">' + s.players + "</span></div>";
  }).join("");
}

function mountFamily(parent, family, maxPlayers, place) {
  const el = document.createElement(family.open ? "button" : "div");
  el.className = "chart";
  el.style.setProperty("--accent", typeHex(family.id));
  if (family.open) el.type = "button";
  const players = family.stakes.reduce((n, s) => n + s.players, 0);
  const tables = family.stakes.reduce((n, s) => n + s.tables, 0);
  el.innerHTML = "<h3>" + esc(family.title) + " · " + players + "</h3>" +
    '<p class="hint">' + (family.open ? "нажми — типы" : "лимиты") + " · " + tables + " ст.</p>" +
    bars(family.stakes, maxPlayers);
  if (family.open) el.addEventListener("click", () => openFamily(place, family));
  parent.appendChild(el);
}

function openFamily(place, family) {
  document.getElementById("detail-title").textContent = place + " · " + family.title;
  document.getElementById("detail-note").textContent = family.id === "PLO"
    ? "Лимиты отдельно для PLO, PLO5 и PLO6. Число — игроки, наведение — столы."
    : family.id === "MTT"
      ? "Турниры этого разбора. Число — игроки, наведение — столы."
      : "Лимиты этого разбора. Число — игроки, наведение — столы.";
  const body = document.getElementById("detail-body");
  body.innerHTML = family.groups.map((group) =>
    '<section class="group"><h4>' + esc(group.title) + "</h4>" + bars(group.stakes, 0) + "</section>"
  ).join("");
  body.style.setProperty("--accent", typeHex(family.id));
  dialog.showModal();
}

document.getElementById("detail-close").addEventListener("click", () => dialog.close());
dialog.addEventListener("click", (event) => { if (event.target === dialog) dialog.close(); });

function pad2(n) { return String(n).padStart(2, "0"); }

function rowKind(row) {
  const head = String(row || "").split(" ")[0];
  if (head === "OFC") return { family: "OFC", size: "OFC" };
  if (head === "MTT") return { family: "MTT", size: String(row).split(" ")[1] || "MTT" };
  if (head === "PLO" || head === "PLO5" || head === "PLO6") return { family: "PLO", size: head };
  return { family: "NLH", size: "NLH" };
}

function heatDays(heat) {
  if (!heat || !heat.rows || !heat.rows.length || !heat.hours || !heat.hours.length) return [];
  const byDate = new Map();
  heat.hours.forEach((hour, index) => {
    const date = hour.date || "без даты";
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date).push({ hour, index });
  });
  const days = [];
  const sorted = [...byDate.entries()].reverse();
  for (const [date, entries] of sorted) {
    const known = entries.slice().sort((a, b) => a.hour.key - b.hour.key);
    const columns = [];
    for (let key = known[0].hour.key; key <= known[known.length - 1].hour.key; key += 3600000) {
      const found = known.find((item) => item.hour.key === key);
      if (found) columns.push(found);
      else {
        const clock = new Date(key + ${SHIFT});
        columns.push({ hour: { key, date, label: pad2(clock.getUTCHours()) + ":00" }, index: -1 });
      }
    }
    const rowIndexes = [];
    heat.rows.forEach((row, r) => {
      const alive = columns.some((col) => col.index >= 0 && heat.values[r][col.index]);
      if (alive) rowIndexes.push(r);
    });
    if (rowIndexes.length) days.push({ date, columns, rowIndexes });
  }
  return days;
}

function daySummary(heat, columns, rowIndexes, family) {
  let best = null;
  let samples = 0;
  columns.forEach((col) => {
    if (col.index < 0 || !rowIndexes.some((r) => heat.values[r][col.index])) return;
    samples += 1;
    const value = col.hour.peaks[family];
    if (!value) return;
    if (!best || value.players > best.players || (value.players === best.players && value.tables > best.tables)) best = value;
  });
  return { samples, peak: best && best.players, peakTables: best && best.tables, peakAt: best ? best.time : "—" };
}

function daysByFamily(heat) {
  const order = ["NLH", "PLO", "OFC", "MTT"];
  const blocks = order.map((family) => ({ family, days: [] }));
  heatDays(heat).forEach((day) => {
    order.forEach((family, index) => {
      const rowIndexes = day.rowIndexes.filter((r) => rowKind(heat.rows[r]).family === family);
      if (!rowIndexes.length) return;
      const summary = daySummary(heat, day.columns, rowIndexes, family);
      blocks[index].days.push(Object.assign({ date: day.date, columns: day.columns, rowIndexes, family }, summary));
    });
  });
  return blocks.filter((block) => block.days.length);
}

function paintCell(cell, value, max, family, row, when) {
  const rgb = typeRgb(family);
  if (!value) {
    cell.classList.add("none");
    cell.title = row + " · " + when + " · нет снимка";
    return;
  }
  cell.title = row + " · " + when + " · " + value[0] + " игр. · " + value[1] + " ст.";
  if (!(value[0] > 0)) {
    cell.classList.add("zero");
    cell.textContent = "0";
    return;
  }
  const tone = isDark() ? Math.max(0.28, value[0] / max) : 0.18 + 0.7 * (value[0] / max);
  cell.style.background = "rgba(" + rgb + ", " + tone.toFixed(3) + ")";
  cell.style.color = !isDark() || tone > 0.62 ? token("--hot-ink") : token("--ink");
  cell.textContent = String(value[0]);
}

function buildHeatGrid(heat, day) {
  let max = 1;
  day.rowIndexes.forEach((r) => {
    day.columns.forEach((col) => {
      if (col.index < 0) return;
      const value = heat.values[r][col.index];
      if (value && value[0] > max) max = value[0];
    });
  });
  const scroll = document.createElement("div");
  scroll.className = "heat-scroll";
  const grid = document.createElement("div");
  grid.className = "heat-grid";
  grid.style.gridTemplateColumns = "168px repeat(" + day.columns.length + ", 46px)";
  grid.appendChild(document.createElement("div"));
  day.columns.forEach((col) => {
    const label = document.createElement("div");
    label.className = "heat-hour";
    label.textContent = col.hour.label;
    grid.appendChild(label);
  });
  day.rowIndexes.forEach((r) => {
    const row = heat.rows[r];
    const name = document.createElement("div");
    name.className = "heat-rowlabel";
    name.style.borderLeft = "3px solid " + typeHex(day.family);
    name.style.paddingLeft = "8px";
    name.textContent = row;
    grid.appendChild(name);
    day.columns.forEach((col) => {
      const cell = document.createElement("div");
      cell.className = "heat-cell";
      const value = col.index >= 0 ? heat.values[r][col.index] : null;
      paintCell(cell, value, max, day.family, row, day.date + " " + col.hour.label);
      grid.appendChild(cell);
    });
  });
  scroll.appendChild(grid);
  return scroll;
}

function openDay(place, day, heat) {
  document.getElementById("detail-title").textContent = place + " · " + day.family + " · " + day.date;
  document.getElementById("detail-note").textContent =
    (day.peak == null ? "Пик неизвестен" : "Пик " + day.peak + " в " + day.peakAt) + ", часов с данными " + day.samples +
    ". В ячейках показана сумма максимумов по клубам на этом лимите. Пустая клетка означает отсутствие данных.";
  const body = document.getElementById("detail-body");
  body.innerHTML = "";
  body.style.setProperty("--accent", typeHex(day.family));
  const sizes = [];
  day.rowIndexes.forEach((r) => {
    const size = rowKind(heat.rows[r]).size;
    if (!sizes.includes(size)) sizes.push(size);
  });
  sizes.forEach((size) => {
    const section = document.createElement("section");
    section.className = "heat-size";
    if (sizes.length > 1) {
      const heading = document.createElement("h4");
      heading.textContent = size;
      section.appendChild(heading);
    }
    section.appendChild(buildHeatGrid(heat, {
      date: day.date,
      family: day.family,
      columns: day.columns,
      rowIndexes: day.rowIndexes.filter((r) => rowKind(heat.rows[r]).size === size),
    }));
    body.appendChild(section);
  });
  const scale = document.createElement("div");
  scale.className = "heat-scale";
  scale.innerHTML = "<span>меньше</span><i></i><span>больше игроков</span>";
  body.appendChild(scale);
  dialog.showModal();
}

function mountHeat(parent, heat, place) {
  const box = document.createElement("div");
  box.className = "heat";
  const title = document.createElement("h3");
  title.textContent = "По дням";
  title.style.color = "var(--nlh)";
  const hint = document.createElement("p");
  hint.className = "hint";
  hint.textContent = "NLH, PLO, OFC и MTT отдельно. Полоска показывает пик игроков по одновременным снимкам. Для старых данных без точного времени показано тире. Нажми день, чтобы открыть его часы.";
  box.appendChild(title);
  box.appendChild(hint);
  const blocks = daysByFamily(heat);
  if (!blocks.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Пока один снимок не накопился в часы. Следующие появятся, пока приложение запущено.";
    box.appendChild(empty);
    parent.appendChild(box);
    return;
  }
  const types = document.createElement("div");
  types.className = "day-types";
  blocks.forEach((block) => {
    const card = document.createElement("div");
    card.className = "day-type";
    card.style.setProperty("--accent", typeHex(block.family));
    const heading = document.createElement("h4");
    heading.textContent = block.family;
    card.appendChild(heading);
    const list = document.createElement("div");
    list.className = "day-list";
    const top = Math.max(1, ...block.days.map((day) => day.peak));
    block.days.forEach((day) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "day-line";
      const width = (100 * day.peak) / top;
      const fill = width > 0 ? '<span class="fill" style="width:' + width.toFixed(1) + '%"></span>' : "";
      btn.innerHTML =
        '<span class="day-date">' + esc(day.date) + " · " + day.samples + " ч</span>" +
        '<span class="track">' + fill + "</span>" +
        '<span class="day-when">' + esc(day.peakAt) + "</span>" +
        (day.peak == null ? '<span class="val">—</span>' : '<span class="val" title="' + day.peakTables + ' столов в момент пика">' + day.peak + "</span>");
      btn.addEventListener("click", () => openDay(place, day, heat));
      list.appendChild(btn);
    });
    card.appendChild(list);
    types.appendChild(card);
  });
  box.appendChild(types);
  parent.appendChild(box);
}

function paint() {
  paintTheme();
  root.innerHTML = "";
  const places = REPORT.places || [];
  if (!places.length) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "Галочки не стоят или снимок ещё не снят. Отметь клуб и открой отчёт ещё раз.";
    root.appendChild(empty);
    return;
  }
  let soloTitle = false;
  places.forEach((place) => {
    if (place.solo && !soloTitle && places.some((item) => !item.solo)) {
      soloTitle = true;
      const title = document.createElement("p");
      title.className = "section-title";
      title.textContent = "Клубы без союза";
      root.appendChild(title);
    }
    const section = document.createElement("section");
    section.className = "club";
    const head = document.createElement("div");
    head.className = "club-head";
    const kicker = document.createElement("p");
    kicker.className = "kicker";
    kicker.textContent = place.kicker;
    const title = document.createElement("h2");
    title.textContent = place.label;
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent = place.players + " игроков · " + place.tables + " столов";
    head.appendChild(kicker);
    head.appendChild(title);
    head.appendChild(hint);
    if (place.members && place.members.length) {
      const members = document.createElement("p");
      members.className = "members";
      members.textContent = "Клубы: " + place.members.join(", ");
      head.appendChild(members);
    }
    section.appendChild(head);
    if (place.families && place.families.length) {
      const charts = document.createElement("div");
      charts.className = "charts";
      const maxPlayers = Math.max(1, ...place.families.flatMap((family) => family.stakes.map((stake) => stake.players)));
      place.families.forEach((family) => mountFamily(charts, family, maxPlayers, place.label));
      section.appendChild(charts);
    } else {
      const none = document.createElement("p");
      none.className = "empty";
      none.textContent = "Сейчас столов нет. Ниже остаётся история часов.";
      section.appendChild(none);
    }
    mountHeat(section, place.heat, place.label);
    root.appendChild(section);
  });
}

themeButton.addEventListener("click", () => {
  const next = isDark() ? "light" : "dark";
  document.documentElement.dataset.theme = next;
  try { localStorage.setItem("bros-theme", next); } catch (e) {}
  paint();
});
paint();
if (location.protocol !== "file:") setTimeout(() => location.reload(), 1820000);
</script>
</body>
</html>`;
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
}

function publish(app, roomName, back, picks, warning) {
  const store = readStore(app);
  if (roomName) store.room = roomName;
  const html = renderPage(store, { back, picks, warning });
  writeAtomic(pagePath(app), html);
  return html;
}

module.exports = { captureTables, publish, pagePath, storePath, REPORT_DIR, EXPORT_DIR };
