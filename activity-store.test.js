"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const activity = require("./activity-store");

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "activity-"));
  return { db: activity.openDb(path.join(dir, "activity.sqlite")), dir };
}

function snap(at, clubId, unionId, cash, players, limits) {
  return {
    at,
    hour: activity.hourKey(at),
    app: "xpoker",
    unionId,
    superId: unionId ? "3939" : "",
    clubId,
    cashTables: cash,
    players,
    mttEntries: 1,
    games: { NLH: cash },
    limits: limits || { "0.05/0.1": cash },
    mtt: [{ name: "Sunday", entries: 12, stake: "1/2" }],
  };
}

test("hourly bucket keeps the peak and the latest value", () => {
  const { db, dir } = tempDb();
  const first = Date.parse("2026-12-14T09:05:00Z");
  const second = first + 20 * 60 * 1000;
  activity.recordSnapshots(db, [snap(first, "1", "10", 2, 4)]);
  activity.recordSnapshots(db, [snap(second, "1", "10", 5, 9)]);
  const view = activity.queryActivity(db, { app: "xpoker", scope: "club", id: "1", now: second });
  const point = view.day.find((row) => row.t === activity.hourKey(second));
  assert.equal(point.cash, 5);
  assert.equal(point.cashMax, 5);
  assert.equal(point.players, 9);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a union total is the sum of its clubs", () => {
  const { db, dir } = tempDb();
  const at = Date.parse("2026-12-14T10:10:00Z");
  activity.recordSnapshots(db, [snap(at, "1", "10", 2, 3), snap(at, "2", "10", 4, 7), snap(at, "3", "11", 9, 1)]);
  const view = activity.queryActivity(db, { app: "xpoker", scope: "union", id: "10", now: at });
  assert.equal(view.now.tables, 6);
  assert.equal(view.now.players, 10);
  assert.equal(view.clubCount, 2);
  const point = view.day.find((row) => row.cash != null);
  assert.equal(point.cash, 6);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("week trend and the state badge use a ten percent threshold", () => {
  assert.equal(activity.trendOf(110, 100), 0.1);
  assert.equal(activity.badgeOf(0.11), "растёт");
  assert.equal(activity.badgeOf(-0.11), "падает");
  assert.equal(activity.badgeOf(0.05), "стабилен");
  assert.equal(activity.badgeOf(null), null);
  assert.equal(activity.trendOf(4, 0), null);
});

test("stored trend compares this week with the previous week", () => {
  const { db, dir } = tempDb();
  const now = Date.parse("2026-12-14T12:00:00Z");
  const rows = [];
  for (let day = 13; day >= 0; day -= 1) {
    const at = now - day * 24 * 60 * 60 * 1000;
    const cash = day >= 7 ? 10 : 20;
    rows.push(snap(at, "1", "10", cash, cash));
  }
  activity.recordSnapshots(db, rows);
  const view = activity.queryActivity(db, { app: "xpoker", scope: "club", id: "1", now });
  assert.ok(view.trend > 0.1);
  assert.equal(view.badge, "растёт");
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("cleanup drops raw rows after 7 days and hourly rows after 60 days", () => {
  const { db, dir } = tempDb();
  const now = Date.parse("2026-12-14T12:00:00Z");
  activity.recordSnapshots(db, [
    snap(now - 8 * 24 * 60 * 60 * 1000, "old", "10", 1, 1),
    snap(now - 61 * 24 * 60 * 60 * 1000, "ancient", "10", 1, 1),
    snap(now - 2 * 60 * 60 * 1000, "fresh", "10", 3, 3),
  ]);
  activity.prune(db, now);
  const snaps = db.prepare("SELECT club_id FROM snap ORDER BY club_id").all();
  const hours = db.prepare("SELECT club_id FROM hour_bucket ORDER BY club_id").all();
  assert.deepEqual(snaps.map((row) => row.club_id), ["fresh"]);
  assert.deepEqual(hours.map((row) => row.club_id), ["fresh", "old"]);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the day chart stops at the current hour and leaves gaps", () => {
  const { db, dir } = tempDb();
  const now = Date.parse("2026-12-14T15:40:00Z");
  activity.recordSnapshots(db, [snap(now - 3 * 60 * 60 * 1000, "1", "10", 2, 2)]);
  const view = activity.queryActivity(db, { app: "xpoker", scope: "room", id: "", now });
  assert.ok(view.day.length > 0);
  assert.ok(view.day.every((row) => row.t <= activity.hourKey(now)));
  assert.equal(view.day[view.day.length - 1].t, activity.hourKey(now));
  assert.ok(view.day.some((row) => row.cash == null));
  assert.equal(view.enough, false);
  assert.equal(view.uniquePlayers, false);
  assert.equal(view.mtt[0].guarantee, null);
  assert.equal(view.mtt[0].start, null);
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("snapshots count real game types and stakes", () => {
  const rows = activity.buildSnapshots("xpoker", [
    { club: "7", league: "10", superLeague: "", gameType: "NLH", bb: 0.1, ante: 0, playerCount: 4, livePlayersCount: 5, tableId: "a", tableName: "NLH" },
    { club: "7", league: "10", superLeague: "", gameType: "PLO5", bb: 0.1, ante: 0, playerCount: 2, tableId: "b", tableName: "PLO5" },
    { club: "7", league: "10", superLeague: "", gameType: "MTT", bb: 1, ante: 0, playerCount: 40, tableId: "c", tableName: "Main" },
  ], Date.parse("2026-12-14T12:00:00Z"));
  assert.equal(rows.length, 1);
  assert.equal(rows[0].cashTables, 2);
  assert.equal(rows[0].players, 7);
  assert.equal(rows[0].games.NLH, 1);
  assert.equal(rows[0].games.PLO5, 1);
  assert.equal(rows[0].mttEntries, 40);
  assert.equal(rows[0].mtt[0].name, "Main");
  assert.equal(rows[0].limits["0.05/0.1"], 2);
});
