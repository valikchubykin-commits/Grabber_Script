"use strict";

const { superIdOf, superTitle, unionTitle } = require("./seating");

function cleanId(value) {
  if (value == null) return "";
  const id = String(typeof value === "object" ? (value.id ?? value.value ?? "") : value).trim();
  return /^\d+$/.test(id) && id !== "0" ? id : "";
}

function classify(table) {
  const game = String(table.gameType || "").toUpperCase();
  const name = String(table.tableName || "").toUpperCase();
  const src = `${game} ${name}`;
  if (/MTT/.test(game)) {
    return { kind: "mtt", family: /PLO/.test(game) ? "MTT PLO" : "MTT", size: /PLO6/.test(game) ? "PLO6" : /PLO5/.test(game) ? "PLO5" : /PLO/.test(game) ? "PLO" : "NLH" };
  }
  if (/OFC/.test(src)) return { kind: "cash", family: "OFC", size: "OFC" };
  if (/PLO6/.test(src)) return { kind: "cash", family: "PLO", size: "PLO6" };
  if (/PLO5/.test(src)) return { kind: "cash", family: "PLO", size: "PLO5" };
  if (/PLO/.test(src)) return { kind: "cash", family: "PLO", size: "PLO" };
  if (/NLH|HOLD/.test(src)) return { kind: "cash", family: "NLH", size: "NLH" };
  return { kind: "cash", family: game || "CASH", size: game || "CASH" };
}

function stakeOf(table) {
  const bb = Number(table.bb) || 0;
  const ante = Number(table.ante) || 0;
  if (!(bb > 0) && !(ante > 0)) return "без лимита";
  const sb = bb > 0 ? bb / 2 : 0;
  const blinds = bb > 0 ? `${trimNum(sb)}/${trimNum(bb)}` : "";
  return ante > 0 ? `${blinds}${blinds ? " " : ""}ante ${trimNum(ante)}` : blinds;
}

function trimNum(value) {
  const rounded = Math.round(Number(value) * 100) / 100;
  if (Math.abs(rounded - Math.round(rounded)) < 0.001) return String(Math.round(rounded));
  return String(rounded);
}

function keepKind(picks, clubId, kind) {
  const row = picks && picks[clubId];
  return Boolean(row && row[kind]);
}

function parseReport(tables, picks) {
  const unions = new Map();
  let skipped = 0;
  for (const table of tables || []) {
    const clubId = cleanId(table.club);
    if (!clubId) {
      skipped += 1;
      continue;
    }
    const kindInfo = classify(table);
    if (!keepKind(picks, clubId, kindInfo.kind)) continue;
    const league = cleanId(table.league);
    const superId = superIdOf(league, table.superLeague);
    if (!unions.has(league)) {
      unions.set(league, { id: league, name: unionTitle(league), superId, superName: superTitle(superId), clubs: new Map() });
    }
    const union = unions.get(league);
    if (!union.clubs.has(clubId)) {
      union.clubs.set(clubId, { id: clubId, name: `Клуб ${clubId}`, cash: new Map(), mtt: [] });
    }
    const club = union.clubs.get(clubId);
    const players = Number(table.playerCount) || 0;
    if (kindInfo.kind === "mtt") {
      club.mtt.push({
        id: String(table.tableId || ""),
        name: String(table.tableName || table.tableId || ""),
        family: kindInfo.family,
        size: kindInfo.size,
        players,
        max: Number(table.maxPlayer) || 0,
        stake: stakeOf(table),
      });
      continue;
    }
    const family = kindInfo.size === "NLH" || kindInfo.family === "NLH" ? "NLH" : kindInfo.size || kindInfo.family;
    if (!club.cash.has(family)) club.cash.set(family, new Map());
    const stakes = club.cash.get(family);
    const stake = stakeOf(table);
    const bucket = stakes.get(stake) || { stake, tables: 0, players: 0 };
    bucket.tables += 1;
    bucket.players += players;
    stakes.set(stake, bucket);
  }
  const list = [...unions.values()].map((union) => ({
    id: union.id,
    name: union.name,
    superId: union.superId || "",
    superName: union.superName || "",
    clubs: [...union.clubs.values()]
      .map((club) => ({
        id: club.id,
        name: club.name,
        cash: [...club.cash.entries()].map(([family, stakes]) => ({
          family,
          stakes: [...stakes.values()].sort((a, b) => stakeRank(a.stake) - stakeRank(b.stake) || a.stake.localeCompare(b.stake)),
        })).sort((a, b) => familyRank(a.family) - familyRank(b.family)),
        mtt: club.mtt.sort((a, b) => a.name.localeCompare(b.name, "ru")),
      }))
      .filter((club) => club.cash.length || club.mtt.length)
      .sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true })),
  })).filter((union) => union.clubs.length);
  list.sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const filtered = Boolean(picks && Object.keys(picks).length);
  return { unions: list, filtered, skipped, tables: (tables || []).length };
}

function familyRank(family) {
  const order = { NLH: 0, PLO: 1, PLO5: 2, PLO6: 3, OFC: 4 };
  return order[family] ?? 9;
}

function stakeRank(stake) {
  const match = String(stake).match(/(\d+(?:\.\d+)?)/);
  return match ? Number(match[1]) : 0;
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
}

function renderReport(report, meta) {
  const unions = report.unions || [];
  const cashTables = unions.reduce((sum, union) => sum + union.clubs.reduce((clubSum, club) => clubSum + club.cash.reduce((n, family) => n + family.stakes.reduce((s, stake) => s + stake.tables, 0), 0), 0), 0);
  const mttTables = unions.reduce((sum, union) => sum + union.clubs.reduce((clubSum, club) => clubSum + club.mtt.length, 0), 0);
  const note = report.note || (report.filtered
    ? "В отчёте только отмеченные клубы: кэш и MTT по своим галочкам."
    : "Галочки не стоят, поэтому ничего не парсится.");
  const empty = report.empty || (report.filtered ? "В отмеченных клубах таких столов нет." : "Отметь клуб или союз, иначе парсинг не идёт.");
  const body = unions.length
    ? renderGrouped(unions)
    : `<p class="empty">${esc(empty)}</p>`;
  const back = meta && meta.back ? meta.back : "/";
  return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(meta && meta.room ? meta.room : "Отчёт")}</title>
<style>
  body { margin: 0; color: #241f1a; font: 16px/1.45 "Segoe UI", sans-serif; background: #efeae2; }
  header { position: sticky; top: 0; padding: 16px 20px; background: rgba(239,234,226,.94); border-bottom: 1px solid rgba(36,31,26,.06); }
  .top { display: flex; gap: 10px; align-items: center; }
  h1 { margin: 0; font-size: 22px; }
  a.back { color: #241f1a; text-decoration: none; border: 1px solid #e0d8cc; background: #fffcf8; border-radius: 12px; padding: 10px 14px; }
  p { color: #6f675e; }
  main { max-width: 920px; margin: 0 auto; padding: 16px 20px 40px; }
  details { background: #fffcf8; border: 1px solid #e6dfd4; border-radius: 16px; margin: 12px 0; padding: 12px 16px; }
  details.super > details { margin: 10px 0 0; background: #fbf8f4; }
  summary { cursor: pointer; font-weight: 650; }
  .club { margin: 14px 0 0; padding-top: 12px; border-top: 1px solid #f0ebe3; }
  h3 { margin: 0 0 8px; font-size: 16px; }
  .family { margin: 8px 0; }
  .tag { display: inline-block; min-width: 52px; margin-right: 8px; color: #8a5a2b; font-weight: 650; }
  .tag.mtt { color: #246354; }
  .stake, .tour { display: flex; justify-content: space-between; gap: 12px; padding: 4px 0; }
  .muted { color: #6f675e; }
</style>
</head>
<body>
<header>
  <div class="top"><a class="back" href="${esc(back)}">Назад</a><h1>${esc(meta && meta.room ? meta.room : "Отчёт")}</h1></div>
  <p>${esc(note)} Кэш ${cashTables}, MTT ${mttTables}.</p>
</header>
<main>${body}</main>
</body>
</html>`;
}

function renderGrouped(unions) {
  const blocks = [];
  const supers = new Map();
  for (const union of unions) {
    if (!union.superId) {
      blocks.push(renderUnion(union));
      continue;
    }
    if (!supers.has(union.superId)) {
      const block = { name: union.superName, unions: [] };
      supers.set(union.superId, block);
      blocks.push(block);
    }
    supers.get(union.superId).unions.push(union);
  }
  return blocks.map((block) => (typeof block === "string" ? block : renderSuper(block))).join("");
}

function renderSuper(block) {
  const clubs = block.unions.reduce((sum, union) => sum + union.clubs.length, 0);
  const unions = block.unions.length;
  const unionLabel = unions % 10 === 1 && unions % 100 !== 11 ? "союз" : unions % 10 >= 2 && unions % 10 <= 4 && (unions % 100 < 12 || unions % 100 > 14) ? "союза" : "союзов";
  return `<details class="super" open><summary>${esc(block.name)} · ${unions} ${unionLabel} · ${clubs} клубов</summary>${block.unions.map(renderUnion).join("")}</details>`;
}

function renderUnion(union) {
  const clubs = union.clubs.map(renderClub).join("");
  return `<details open><summary>${esc(union.name)} · ${union.clubs.length}</summary>${clubs}</details>`;
}

function renderClub(club) {
  const cash = club.cash.map((family) => {
    const rows = family.stakes.map((stake) => `<div class="stake"><span>${esc(stake.stake)}</span><span class="muted">${stake.tables} стол. · ${stake.players} игр.</span></div>`).join("");
    return `<div class="family"><span class="tag">${esc(family.family)}</span>${rows}</div>`;
  }).join("");
  const mtt = club.mtt.map((tour) => `<div class="tour"><span><span class="tag mtt">${esc(tour.family)}</span>${esc(tour.name)}</span><span class="muted">${tour.players}${tour.max ? "/" + tour.max : ""} · блайнд ${esc(tour.stake)}</span></div>`).join("");
  return `<section class="club"><h3>${esc(club.name)}</h3>${cash}${mtt}</section>`;
}

function coverage(union, picks) {
  const cashClubs = union.clubs.filter((club) => (club.cash || []).length);
  const mttClubs = union.clubs.filter((club) => (club.mtt || []).length);
  return {
    cash: Boolean(cashClubs.length && cashClubs.every((club) => picks[club.id] && picks[club.id].cash)),
    mtt: Boolean(mttClubs.length && mttClubs.every((club) => picks[club.id] && picks[club.id].mtt)),
  };
}

function targetsForUnion(union, picks) {
  const whole = coverage(union, picks);
  const lines = [];
  if (whole.cash || whole.mtt) {
    lines.push({
      level: "union",
      name: union.name,
      superId: union.superId || "",
      superName: union.superName || "",
      cash: whole.cash,
      mtt: whole.mtt,
    });
  }
  for (const club of union.clubs) {
    const pick = picks[club.id] || {};
    const cash = Boolean(pick.cash && (club.cash || []).length && !whole.cash);
    const mtt = Boolean(pick.mtt && (club.mtt || []).length && !whole.mtt);
    if (!cash && !mtt) continue;
    lines.push({ level: "club", name: club.name, cash, mtt });
  }
  return lines;
}

function kindCovered(members, picks, kind) {
  const relevant = (members || []).filter((union) =>
    (union.clubs || []).some((club) => (club[kind] || []).length)
  );
  return Boolean(relevant.length && relevant.every((union) => coverage(union, picks)[kind]));
}

function parsesAll(unions, picks) {
  const selected = picks || {};
  let any = false;
  for (const union of unions || []) {
    for (const club of union.clubs || []) {
      if ((club.cash || []).length) {
        any = true;
        if (!(selected[club.id] && selected[club.id].cash)) return false;
      }
      if ((club.mtt || []).length) {
        any = true;
        if (!(selected[club.id] && selected[club.id].mtt)) return false;
      }
    }
  }
  return any;
}

function parsingTargets(unions, picks) {
  const selected = picks || {};
  const blocks = [];
  const supers = new Map();
  for (const union of unions || []) {
    const lines = targetsForUnion(union, selected);
    if (!lines.length) continue;
    const superId = union.superId || "";
    if (!superId) {
      blocks.push({ lines });
      continue;
    }
    if (!supers.has(superId)) {
      const block = { superId, superName: union.superName || `Суперсоюз ${superId}`, lines: [] };
      supers.set(superId, block);
      blocks.push(block);
    }
    supers.get(superId).lines.push(...lines);
  }
  const out = [];
  for (const block of blocks) {
    if (!block.superId) {
      out.push(...block.lines);
      continue;
    }
    const members = (unions || []).filter((union) => union.superId === block.superId);
    const covered = { cash: kindCovered(members, selected, "cash"), mtt: kindCovered(members, selected, "mtt") };
    if (covered.cash || covered.mtt) {
      const rest = [];
      for (const line of block.lines) {
        const cash = Boolean(line.cash && !covered.cash);
        const mtt = Boolean(line.mtt && !covered.mtt);
        if (!cash && !mtt) continue;
        rest.push({ ...line, cash, mtt });
      }
      out.push({ level: "super", name: block.superName, cash: covered.cash, mtt: covered.mtt });
      out.push(...rest);
      continue;
    }
    out.push(...block.lines);
  }
  return out;
}

module.exports = { parseReport, renderReport, classify, parsingTargets, parsesAll, stakeOf, cleanId };
