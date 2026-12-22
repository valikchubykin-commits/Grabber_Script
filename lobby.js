"use strict";

const DS_UID = "P8E80F9AEF21F6940";

function cleanId(value) {
  const id = String(value == null ? "" : value).trim();
  return /^\d+$/.test(id) && id !== "0" ? id : "";
}

function cleanName(value) {
  const name = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  if (!name || name.length > 64) return "";
  return name;
}

function decodeName(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (!/^[A-Za-z0-9+/=]+$/.test(text) || text.length < 8) return text;
  try {
    const decoded = Buffer.from(text, "base64").toString("utf8").trim();
    if (decoded && /[\x20-\x7E\u0400-\u04FF]/.test(decoded) && !/[\x00-\x08]/.test(decoded)) return decoded;
  } catch {
    // оставляем исходное имя
  }
  return text;
}

function parseBlob(blob) {
  try {
    return JSON.parse(blob);
  } catch {
    if (!blob.includes('\\"')) return null;
    try {
      return JSON.parse(blob.replace(/\\"/g, '"').replace(/\\\\/g, "\\"));
    } catch {
      return null;
    }
  }
}

function extractJson(raw, fromIdx) {
  const start = raw.indexOf("{", fromIdx);
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return { end: i + 1, obj: parseBlob(raw.slice(start, i + 1)) };
    }
  }
  return null;
}

function lineTime(raw, at) {
  const lineStart = raw.lastIndexOf("\n", at) + 1;
  const head = raw.slice(lineStart, at);
  const match = head.match(/(\d{4}-\d{2}-\d{2}T[\d:.]+Z)/);
  if (!match) return 0;
  const ts = Date.parse(match[1]);
  return Number.isFinite(ts) ? ts : 0;
}

function unionOf(row) {
  if (!row || typeof row !== "object") return undefined;
  return row.unionID ?? row.unionId ?? row.myUnionID ?? row.myUnionId ?? row.union_no ?? row.aid ?? row.league;
}

function clubOf(row, fallback) {
  if (!row || typeof row !== "object") return fallback;
  return row.clubID ?? row.clubId ?? row.cid ?? row.club_no ?? row.myClubID ?? row.myClubId ?? fallback;
}

function kindOf(row) {
  if (!row || typeof row !== "object") return "";
  const si = String(row.si_no || "").toUpperCase();
  if (/MTT|SNG|TOUR/.test(si)) return "mtt";
  if (/RING/.test(si)) return "cash";
  if (row.mtt_starttime || row.mtt_late_reg) return "mtt";
  if (Number(row.mtt_customer_buyin) > 0 && Number(row.mtt_max_player) > 0) return "mtt";
  const game = String(row.gameType || "").toUpperCase();
  if (/\bMTT\b/.test(game) && !/XMTT/.test(game)) return "mtt";
  const id = cleanId(row.matchID || row.matchId || row.tableId || row.table_no) || cleanId(row.tour_no);
  if (!id) return "";
  const type = Number(row.matchType);
  if (Number.isFinite(type) && type >= 100) return "mtt";
  return "cash";
}

function tableFrom(row, clubId, ts) {
  const id = cleanId(row.matchID || row.matchId || row.tableId || row.table_no) || cleanId(row.tour_no);
  if (!id) return null;
  const kind = kindOf(row);
  if (!kind) return null;
  const name = decodeName(row.name || row.tableName || row.displayID) || id;
  const players = Number(row.playerCount ?? row.totalEntriesCount) || 0;
  return {
    id,
    name,
    kind,
    clubId,
    players,
    seenAt: ts || 0,
  };
}

function parseLobby(raw) {
  const text = String(raw || "");
  const clubs = new Map();
  const unions = new Map();
  const cashSnaps = new Map();
  const mttSnaps = new Map();

  function touchUnion(id, name) {
    const unionId = cleanId(id);
    if (!unionId) return "";
    const row = unions.get(unionId) || { id: unionId, name: "" };
    const next = cleanName(name);
    if (next) row.name = next;
    unions.set(unionId, row);
    return unionId;
  }

  function touchClub(id, name, unionId, unionName) {
    const clubId = cleanId(id);
    if (!clubId) return "";
    const row = clubs.get(clubId) || { id: clubId, name: "", unionId: "", unionName: "" };
    const next = cleanName(name);
    if (next) row.name = next;
    const uid = touchUnion(unionId, unionName);
    if (uid) row.unionId = uid;
    const named = cleanName(unionName);
    if (named) row.unionName = named;
    clubs.set(clubId, row);
    return clubId;
  }

  function note(obj) {
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return;
    const clubId = clubOf(obj);
    const unionId = unionOf(obj);
    const clubName = obj.clubName || obj.fromClubName || obj.club_name || (obj.matchID || obj.tableId || obj.table_no ? "" : obj.name);
    touchClub(clubId, clubName, unionId, obj.unionName);
    touchUnion(unionId, obj.unionName);
  }

  function noteTree(obj) {
    note(obj);
    if (!obj || typeof obj !== "object") return;
    for (const value of Object.values(obj)) {
      if (!Array.isArray(value)) continue;
      for (const item of value) note(item);
    }
  }

  function putSnap(store, clubId, ts, tables, merge) {
    if (!clubId || !tables.length) return;
    const prev = store.get(clubId);
    if (!merge) {
      if (prev && (ts || 0) < (prev.ts || 0)) return;
      const byId = new Map();
      for (const table of tables) byId.set(table.id, table);
      store.set(clubId, { ts: ts || 0, tables: byId });
      return;
    }
    const byId = prev ? new Map(prev.tables) : new Map();
    for (const table of tables) {
      const old = byId.get(table.id);
      if (!old || (table.seenAt || 0) >= (old.seenAt || 0)) byId.set(table.id, table);
    }
    store.set(clubId, { ts: Math.max(prev ? prev.ts : 0, ts || 0), tables: byId });
  }

  function takeRows(rows, apiClubId, ts, merge) {
    const cash = new Map();
    const mtt = new Map();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const clubId = touchClub(
        clubOf(row, apiClubId),
        row.clubName || row.fromClubName || row.club_name,
        unionOf(row),
        row.unionName,
      ) || cleanId(apiClubId);
      const table = tableFrom(row, clubId, ts);
      if (!table || !table.clubId) continue;
      const bucket = table.kind === "mtt" ? mtt : cash;
      if (!bucket.has(table.clubId)) bucket.set(table.clubId, []);
      bucket.get(table.clubId).push(table);
    }
    for (const [clubId, tables] of cash) putSnap(cashSnaps, clubId, ts, tables, merge);
    for (const [clubId, tables] of mtt) putSnap(mttSnaps, clubId, ts, tables, merge);
  }

  const markers = ["*** Sniff:", "HUB SEND:", "ShellLogger:", "P_Club_Game_List"];
  let cursor = 0;
  while (cursor < text.length) {
    let at = -1;
    let kind = "";
    for (const marker of markers) {
      const found = text.indexOf(marker, cursor);
      if (found >= 0 && (at < 0 || found < at)) {
        at = found;
        kind = marker;
      }
    }
    if (at < 0) break;
    const ts = lineTime(text, at);
    const lineStart = text.lastIndexOf("\n", at) + 1;
    const lineEnd = text.indexOf("\n", at);
    const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
    const decoded = line.includes('\\"') ? line.replace(/\\"/g, '"').replace(/\\\\/g, "\\") : line;
    const extracted = extractJson(decoded, 0);
    cursor = lineEnd < 0 ? text.length : lineEnd + 1;
    if (!extracted || !extracted.obj) continue;
    const obj = extracted.obj;
    if (!obj) continue;
    if (kind === "*** Sniff:") {
      const api = obj.PacketData && obj.PacketData.apiData;
      if (!api) continue;
      noteTree(api);
      const matches = Array.isArray(api.clubMatches) ? api.clubMatches : [];
      takeRows(matches, api.clubID || api.clubId, ts, false);
    } else if (obj.Message && Array.isArray(obj.Message.datas)) {
      noteTree(obj.Message);
      takeRows(obj.Message.datas, obj.Message.club_no, ts, true);
    } else if (Array.isArray(obj.rows)) {
      noteTree(obj);
      takeRows(obj.rows, "", ts, false);
    }
  }

  function tablesOf(store, clubId) {
    const snap = store.get(clubId);
    if (!snap) return [];
    return [...snap.tables.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  const clubIds = new Set([...clubs.keys(), ...cashSnaps.keys(), ...mttSnaps.keys()]);
  const grouped = new Map();
  for (const clubId of clubIds) {
    const club = clubs.get(clubId) || { id: clubId, name: "", unionId: "", unionName: "" };
    const union = unions.get(club.unionId);
    const unionName = (union && union.name) || club.unionName || "";
    const unionId = club.unionId || "";
    const key = unionId || "_";
    if (!grouped.has(key)) {
      const known = unionId === "397" ? "Jackpot" : "";
      grouped.set(key, { id: unionId, name: unionName || known || (unionId ? "Союз " + unionId : "Без союза"), clubs: [] });
    }
    const cash = tablesOf(cashSnaps, clubId);
    const mtt = tablesOf(mttSnaps, clubId);
    grouped.get(key).clubs.push({
      id: clubId,
      name: "Клуб " + clubId,
      cash,
      mtt,
    });
  }

  const list = [...grouped.values()];
  for (const union of list) {
    union.clubs.sort((a, b) => a.name.localeCompare(b.name));
    union.cashCount = union.clubs.reduce((sum, club) => sum + club.cash.length, 0);
    union.mttCount = union.clubs.reduce((sum, club) => sum + club.mtt.length, 0);
  }
  list.sort((a, b) => a.name.localeCompare(b.name));
  return { unions: list };
}

function clubsFromMetric(json) {
  const rows = [];
  for (const item of (json && json.data && json.data.result) || []) {
    const metric = item.metric || {};
    const club = cleanId(metric.club);
    if (!club) continue;
    rows.push({ club, league: cleanId(metric.league) });
  }
  return rows;
}

function applyClubRoster(parsed, rows) {
  const unions = (parsed && parsed.unions) || [];
  const seen = new Set();
  for (const union of unions) {
    for (const club of union.clubs) seen.add(club.id);
  }
  for (const row of rows || []) {
    if (!row || seen.has(row.club)) continue;
    let union = unions.find((item) => item.id === row.league);
    if (!union) {
      const known = row.league === "397" ? "Jackpot" : "";
      union = {
        id: row.league,
        name: known || (row.league ? "Союз " + row.league : "Без союза"),
        clubs: [],
        cashCount: 0,
        mttCount: 0,
      };
      unions.push(union);
    }
    union.clubs.push({ id: row.club, name: "Клуб " + row.club, cash: [], mtt: [] });
    seen.add(row.club);
  }
  for (const union of unions) {
    union.clubs.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    union.cashCount = union.clubs.reduce((sum, club) => sum + club.cash.length, 0);
    union.mttCount = union.clubs.reduce((sum, club) => sum + club.mtt.length, 0);
  }
  unions.sort((a, b) => a.name.localeCompare(b.name));
  return { unions };
}

function rangeQuery(app, minutes, filter, limit) {
  const safe = String(app || "").replace(/[^A-Za-z0-9_-]/g, "");
  const query = `{namespace="shell", app="${safe}"} |~ "${filter}"`;
  const end = Date.now();
  const start = end - minutes * 60 * 1000;
  return `/api/datasources/proxy/uid/${encodeURIComponent(DS_UID)}/loki/api/v1/query_range` +
    `?query=${encodeURIComponent(query)}&start=${start * 1e6}&end=${end * 1e6}&limit=${limit}&direction=backward`;
}

function lobbyQuery(app, minutes) {
  return rangeQuery(app, minutes, "table_no", 60);
}

function hubQuery(app, minutes) {
  return rangeQuery(app, minutes, "Sniff:|HUB SEND:", 40);
}

function clubQuery(app, minutes) {
  const safe = String(app || "").replace(/[^A-Za-z0-9_-]/g, "");
  const span = Math.max(5, Number(minutes) || 30);
  const clubRe = '`\\\\"club\\\\":\\\\"(?P<club>\\d+)\\\\"`';
  const leagueRe = '`\\\\"league\\\\":\\\\"(?P<league>\\d+)\\\\"`';
  const query = `sum by (club, league) (count_over_time({namespace="shell", app="${safe}"} |~ "HammerFellLobby" | regexp ${clubRe} | regexp ${leagueRe} [${span}m]))`;
  return `/api/datasources/proxy/uid/${encodeURIComponent(DS_UID)}/loki/api/v1/query?query=${encodeURIComponent(query)}&time=${Date.now() * 1e6}`;
}

function linesFromGrafana(json) {
  const rows = [];
  for (const stream of (json && json.data && json.data.result) || []) {
    for (const value of stream.values || []) {
      const line = String(value[1] || "").trim();
      if (line) rows.push(line);
    }
  }
  return rows.join("\n");
}

module.exports = { parseLobby, applyClubRoster, clubsFromMetric, lobbyQuery, hubQuery, clubQuery, linesFromGrafana, DS_UID };
