"use strict";

const NEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const SEEDED_AGE_MS = 8 * 24 * 60 * 60 * 1000;

function clonePicks(picks) {
  const out = {};
  if (!picks || typeof picks !== "object") return out;
  for (const [id, value] of Object.entries(picks)) {
    if (!value || typeof value !== "object") continue;
    const cash = Boolean(value.cash);
    const mtt = Boolean(value.mtt);
    if (cash || mtt) out[String(id)] = { cash, mtt };
  }
  return out;
}

function ensureRoom(store, app) {
  if (!store.rooms || typeof store.rooms !== "object") store.rooms = {};
  if (!store.rooms[app]) store.rooms[app] = { seeded: false, autoAdd: false, clubs: {} };
  const room = store.rooms[app];
  if (!room.clubs || typeof room.clubs !== "object") room.clubs = {};
  if (typeof room.autoAdd !== "boolean") room.autoAdd = false;
  return room;
}

function uniqueIds(ids) {
  const out = [];
  const seen = new Set();
  for (const id of ids || []) {
    const key = String(id || "").trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function observeClubs(store, app, clubIds, now) {
  const room = ensureRoom(store, app);
  const ids = uniqueIds(clubIds);
  const fresh = [];
  const moment = Number(now) || Date.now();
  if (!room.seeded) {
    const old = new Date(moment - SEEDED_AGE_MS).toISOString();
    for (const id of ids) {
      if (!room.clubs[id]) room.clubs[id] = { firstSeen: old, auto: false };
    }
    room.seeded = true;
    return { fresh, store };
  }
  const seenAt = new Date(moment).toISOString();
  for (const id of ids) {
    if (room.clubs[id]) continue;
    room.clubs[id] = { firstSeen: seenAt, auto: false };
    fresh.push(id);
  }
  return { fresh, store };
}

function markAuto(store, app, ids) {
  const room = ensureRoom(store, app);
  for (const id of uniqueIds(ids)) {
    if (!room.clubs[id]) continue;
    room.clubs[id].auto = true;
  }
  return store;
}

function isNew(entry, now) {
  if (!entry || !entry.firstSeen) return false;
  const seen = Date.parse(entry.firstSeen);
  if (!Number.isFinite(seen)) return false;
  const age = (Number(now) || Date.now()) - seen;
  return age >= 0 && age < NEW_WINDOW_MS;
}

function daysLeft(entry, now) {
  const seen = Date.parse(entry && entry.firstSeen);
  if (!Number.isFinite(seen)) return 0;
  const left = NEW_WINDOW_MS - ((Number(now) || Date.now()) - seen);
  if (left <= 0) return 0;
  return Math.ceil(left / (24 * 60 * 60 * 1000));
}

function playersOf(club, kind) {
  return (club[kind] || []).reduce((sum, table) => sum + (Number(table && table.players) || 0), 0);
}

function uniqueClubs(clubs) {
  const out = [];
  const seen = new Set();
  for (const club of clubs || []) {
    const id = String(club && club.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(club);
  }
  return out;
}

function visibleGroups(unions, query, passes) {
  const q = query.trim().toLowerCase();
  return unions.map((union) => {
    const hit = !q || [union.name, union.superName, union.superId].some((v) => String(v || "").toLowerCase().includes(q));
    const clubs = union.clubs.filter((club) =>
      (hit || club.name.toLowerCase().includes(q) || String(club.id).includes(q)) && passes(club));
    return { union, clubs };
  }).filter((group) => group.clubs.length);
}

function missingKind(club, picks) {
  const pick = (picks && picks[club.id]) || {};
  return {
    cash: Boolean((club.cash || []).length && !pick.cash),
    mtt: Boolean((club.mtt || []).length && !pick.mtt),
  };
}

function pendingCount(clubs, picks) {
  let count = 0;
  for (const club of uniqueClubs(clubs)) {
    const gap = missingKind(club, picks);
    if (gap.cash || gap.mtt) count += 1;
  }
  return count;
}

function addAll(clubs, picks, opts) {
  const wantCash = !opts || opts.cash !== false;
  const wantMtt = !opts || opts.mtt !== false;
  const next = clonePicks(picks);
  let clubsAdded = 0;
  let cashTables = 0;
  let mttTables = 0;
  let accounts = 0;
  const addedIds = [];
  for (const club of uniqueClubs(clubs)) {
    const prev = next[club.id] || { cash: false, mtt: false };
    let gained = false;
    if (wantCash && (club.cash || []).length && !prev.cash) {
      cashTables += club.cash.length;
      accounts += playersOf(club, "cash");
      prev.cash = true;
      gained = true;
    }
    if (wantMtt && (club.mtt || []).length && !prev.mtt) {
      mttTables += club.mtt.length;
      accounts += playersOf(club, "mtt");
      prev.mtt = true;
      gained = true;
    }
    if (prev.cash || prev.mtt) next[club.id] = { cash: Boolean(prev.cash), mtt: Boolean(prev.mtt) };
    else delete next[club.id];
    if (gained) {
      clubsAdded += 1;
      addedIds.push(String(club.id));
    }
  }
  return { picks: next, clubsAdded, cashTables, mttTables, accounts, addedIds };
}

function applyAuto(picks, clubs, freshIds, enabled) {
  if (!enabled) {
    return { picks: clonePicks(picks), clubsAdded: 0, cashTables: 0, mttTables: 0, accounts: 0, addedIds: [] };
  }
  const fresh = new Set(uniqueIds(freshIds));
  const targets = uniqueClubs(clubs).filter((club) => fresh.has(String(club.id)));
  return addAll(targets, picks, { cash: true, mtt: true });
}

function roomStats(clubs, picks, seen, now) {
  let total = 0;
  let inParser = 0;
  let cashTables = 0;
  let mttTables = 0;
  let accounts = 0;
  let fresh = 0;
  for (const club of uniqueClubs(clubs)) {
    total += 1;
    const pick = (picks && picks[club.id]) || {};
    const cashOn = Boolean(pick.cash && (club.cash || []).length);
    const mttOn = Boolean(pick.mtt && (club.mtt || []).length);
    if (cashOn || mttOn) inParser += 1;
    if (cashOn) {
      cashTables += club.cash.length;
      accounts += playersOf(club, "cash");
    }
    if (mttOn) {
      mttTables += club.mtt.length;
      accounts += playersOf(club, "mtt");
    }
    const entry = seen && seen[club.id];
    if (isNew(entry, now)) fresh += 1;
  }
  return { total, inParser, cashTables, mttTables, accounts, fresh };
}

const api = {
  visibleGroups,
  NEW_WINDOW_MS,
  clonePicks,
  ensureRoom,
  observeClubs,
  markAuto,
  isNew,
  daysLeft,
  pendingCount,
  addAll,
  applyAuto,
  roomStats,
};

if (typeof module !== "undefined" && module.exports) module.exports = api;
if (typeof window !== "undefined") window.ClubSeen = api;
