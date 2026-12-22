"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { Readable } = require("node:stream");
const vm = require("node:vm");
const activity = require("./activity-store");
const seen = require("./club-seen");
const { createPickQueue } = require("./pick-queue");

const app = "xpoker";
const at = Date.parse("2026-12-10T08:10:00Z");
const next = at + 600000;
function tables(club, count, gameType = "NLH") {
  return Array.from({ length: count }, (_, i) => ({
    club, league: "10", superLeague: "99", playerCount: 3, bb: 2, gameType,
    tableId: [club, gameType, i].join("-"),
  }));
}

function fixture(t, fetchTables = async () => ({ ok: false, error: "offline" })) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parser-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const file of fs.readdirSync(__dirname)) {
    if (file.endsWith(".js") && !file.endsWith(".test.js")) fs.copyFileSync(path.join(__dirname, file), path.join(dir, file));
  }
  const load = (file) => require(path.join(dir, file));
  const output = path.join(dir, "output");
  fs.mkdirSync(output);
  fs.writeFileSync(path.join(output, "admin-access.json"), JSON.stringify({ login: "fixture", password: "fixture" }));
  const seating = load("seating");
  seating.fetchTables = fetchTables;
  const { handle } = load("admin-app");
  async function request(url, body) {
    const req = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
    Object.assign(req, { url, method: body ? "POST" : "GET" });
    let result;
    await handle(req, {
      writeHead(status) { assert.equal(status, 200); },
      end(text) { result = url.startsWith("/api/") ? JSON.parse(text) : String(text); },
    });
    return result;
  }
  return { dir, load, request, output, seating };
}

function parseReport(html) {
  return JSON.parse(html.match(/const REPORT = (.*);/)[1]);
}

test("room, union and super peaks use simultaneous totals", (t) => {
  const db = activity.openDb(":memory:");
  t.after(() => db.close());
  activity.recordSnapshots(db, activity.buildSnapshots(app, [...tables("1", 10), ...tables("2", 1)], at));
  activity.recordSnapshots(db, activity.buildSnapshots(app, [...tables("1", 1), ...tables("2", 10)], next));
  for (const [scope, id] of [["room", ""], ["union", "10"], ["super", "99"]]) {
    const view = activity.queryActivity(db, { app, scope, id, now: next });
    assert.deepEqual(view.peak, { tables: 11, at });
    assert.equal(view.day.at(-1).playersMax, 33);
    assert.equal(view.now.tables, 11);
  }
});

test("missing clubs and a successful empty room are zero, missing scan is unknown", (t) => {
  const db = activity.openDb(":memory:");
  t.after(() => db.close());
  const read = (now, scope = "room") => activity.queryActivity(db, { app, now, scope, id: "1" });
  assert.equal(read(at).now.tables, null);
  activity.recordSnapshots(db, activity.buildSnapshots(app, tables("1", 4), at));
  activity.recordSnapshots(db, activity.buildSnapshots(app, tables("2", 2), next));
  assert.equal(read(next, "club").now.tables, 0);
  assert.equal(read(next).day.at(-1).cash, 2);
  activity.recordSnapshots(db, [], { app, at: next + 1000 });
  const empty = read(next + 1000);
  assert.equal(empty.now.tables, 0);
  assert.equal(empty.day.at(-1).cash, 0);
  assert.equal(empty.peak.tables, 4);
  assert.equal(empty.scannedAt, next + 1000);
});

test("legacy SQLite data is backfilled and survives reopening", (t) => {
  const { dir } = fixture(t);
  const file = path.join(dir, "sample.sqlite");
  const first = activity.openDb(file);
  activity.recordSnapshots(first, activity.buildSnapshots(app, tables("1", 3), at));
  first.exec("DROP TABLE room_scan");
  first.close();
  const db = activity.openDb(file);
  try { assert.equal(activity.queryActivity(db, { app, now: next }).now.tables, 3); }
  finally { db.close(); }
});

test("export filters unselected clubs and kinds without losing history", async (t) => {
  const { request, load } = fixture(t);
  const report = load("report-store");
  const items = [...tables("1", 1), ...tables("1", 1, "MTT"), ...tables("2", 2)];
  report.captureTables(app, "Xpoker", items, { 1: { cash: true, mtt: true }, 2: { cash: true } });
  const html = () => fs.readFileSync(report.pagePath(app), "utf8");
  const history = () => fs.readFileSync(report.storePath(app), "utf8");
  const before = history();
  await request("/api/picks", { app, picks: { 1: { cash: true } } });
  let places = parseReport(html()).places;
  assert.equal(places[0].tables, 1);
  assert.deepEqual(places[0].members, ["Клуб 1"]);
  assert.ok(places[0].heat.rows.every((row) => !row.includes("MTT")));
  await request("/api/picks", { app, picks: {} });
  assert.deepEqual(parseReport(html()).places, []);
  assert.equal(history(), before);
  report.captureTables(app, "Xpoker", [], {});
  assert.deepEqual(JSON.parse(history()).clubs["1"].latest, {});
  assert.equal(Object.keys(JSON.parse(history()).clubs["1"].hours).length, 1);
});

test("a failed refresh leaves the saved report intact and marks cached results", async (t) => {
  let response = { ok: true, tables: tables("1", 2) };
  let calls = 0;
  const { request, load, output } = fixture(t, async () => { calls++; return response; });
  const report = load("report-store");
  const get = () => request("/api/lobby?app=xpoker&fresh=1");
  fs.writeFileSync(path.join(output, "club-picks.json"), JSON.stringify({ xpoker: { 1: { cash: true } } }));
  const [first] = await Promise.all([get(), get()]);
  assert.equal(calls, 1);
  const saved = fs.readFileSync(report.storePath(app), "utf8");
  response = { ok: false, error: "offline", tables: [] };
  const stale = await get();
  assert.equal(stale.stale, true);
  assert.equal(stale.scannedAt, first.scannedAt);
  assert.equal(stale.unions[0].cashCount, 2);
  assert.equal(fs.readFileSync(report.storePath(app), "utf8"), saved);
  assert.match(fs.readFileSync(report.pagePath(app), "utf8"), /Лобби недоступно/);
  response = { ok: true, tables: [] };
  assert.equal((await get()).stale, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(report.storePath(app))).clubs["1"].latest, {});
});

test("invalid saved picks cannot be overwritten by a later request", async (t) => {
  const { request, output } = fixture(t);
  const file = path.join(output, "club-picks.json");
  fs.writeFileSync(file, "{broken");
  await assert.rejects(request("/api/picks", { app, picks: {} }), /Повреждён/);
  assert.equal(fs.readFileSync(file, "utf8"), "{broken");
});

test("no Telegram configuration never counts as a delivery", async (t) => {
  const alerts = fixture(t).load("bros-alerts");
  const picks = { 1: { cash: true, mtt: true } };
  await alerts.applySnapshot([], picks);
  const result = await alerts.applySnapshot([...tables("1", 1), ...tables("1", 1, "MTT")], picks);
  assert.deepEqual(result.sent, { cash: 0, mtt: 0 });
  assert.equal(result.lastCashAt, 0);
  assert.equal(result.lastMttAt, 0);
  assert.deepEqual(alerts.readState().seenCash, {});
  assert.deepEqual(alerts.readState().seenMtt, {});
});

test("pending changes flush in sequence and can be retried after failure", async () => {
  let release;
  const waiting = new Promise((resolve) => { release = resolve; });
  const sent = [];
  const queue = createPickQueue(async (body) => {
    sent.push(JSON.parse(body));
    if (sent.length === 1) await waiting;
    if (sent.length === 2) throw new Error("offline");
    return { ok: true };
  }, () => {});
  queue.schedule(1);
  const first = queue.flush();
  queue.schedule(2);
  queue.schedule(3);
  assert.deepEqual(sent, [1]);
  release();
  assert.equal(await first, false);
  assert.equal(queue.dirty(), true);
  assert.equal(await queue.flush(), true);
  assert.equal(queue.dirty(), false);
  assert.deepEqual(sent, [1, 3, 3]);
});

test("bulk actions use only matching visible clubs", () => {
  const clubs = ["11", "12", "23"].map((id) => ({ name: "Клуб " + id, id, cash: [{}], mtt: [] }));
  const groups = seen.visibleGroups([{ name: "Союз", clubs }], "1", (club) => club.id !== "12");
  assert.deepEqual(seen.addAll(groups[0].clubs, {}).addedIds, ["11"]);
});

test("both HTML screens and their local scripts compile", async (t) => {
  const { request } = fixture(t);
  for (const url of ["/", "/clubs?app=xpoker"]) {
    const page = await request(url);
    for (const match of page.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
    for (const match of page.matchAll(/<script src="(\/[^"]+)"/g)) new vm.Script(await request(match[1]));
  }
});

test("HTML peaks are simultaneous across clubs, filtered and stable after republish", (t) => {
  const report = fixture(t).load("report-store");
  const picks = { 1: { cash: true }, 2: { cash: true } };
  const clock = t.mock.method(Date, "now", () => at);
  report.captureTables(app, "Xpoker", [...tables("1", 10), ...tables("2", 1)], picks);
  clock.mock.mockImplementation(() => next);
  report.captureTables(app, "Xpoker", [...tables("1", 1), ...tables("2", 10)], picks);
  const peak = (selection) => {
    const html = report.publish(app, "Xpoker", "", selection);
    for (const match of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) new vm.Script(match[1]);
    return parseReport(html).places[0].heat.hours[0].peaks.NLH;
  };
  assert.deepEqual(peak(picks), { players: 33, tables: 11, time: "11:10" });
  assert.deepEqual(peak({ 2: { cash: true } }), { players: 30, tables: 10, time: "11:20" });
});

test("first unavailable lobby reports a failure without inventing zero tables", async (t) => {
  const { request, load } = fixture(t);
  const lobby = await request("/api/lobby?app=xpoker");
  assert.equal(lobby.ok, false);
  assert.equal(lobby.error, "offline");
  assert.equal(fs.existsSync(load("report-store").storePath(app)), false);
  const state = await request("/api/state");
  assert.equal(state.parsing[0].stale, true);
  assert.equal(state.parsing[0].stats, undefined);
});

test("both screens use one sidebar, original room logos and local status data", async (t) => {
  const { request, dir, output } = fixture(t);
  for (const page of ["/", "/clubs?app=xpoker"]) {
    const html = await request(page);
    assert.equal(html.match(/src="\/sidebar.js"/g).length, 1);
    assert.match(html, /Sidebar\.mount/);
    assert.doesNotMatch(html, /id="nav-clubs"/);
    for (const room of require("./seating").ROOMS) assert.ok(html.includes(room.logo));
  }
  fs.writeFileSync(path.join(output, "club-picks.json"), JSON.stringify({ xpoker: { 1: { cash: true, mtt: true }, 2: { mtt: true } } }));
  fs.writeFileSync(path.join(dir, "sheet.config.json"), JSON.stringify({ sheets: [
    { url: "https://docs.google.com/spreadsheets/d/example/edit", tab: "Demo", room: "xpoker", on: true, dryRun: true }
  ] }));
  const status = await request("/api/sidebar");
  assert.equal(status.rooms.xpoker.count, 2);
  assert.equal(status.rooms.xpoker.busy, false);
  assert.equal(status.sheets[0].tab, "Demo");
  assert.equal(status.sheets[0].dryRun, true);
  assert.equal(status.sheets[0].url, undefined);
  assert.equal(status.login, undefined);
  assert.equal(status.password, undefined);
  assert.equal(status.cookie, undefined);
  assert.equal(status.rooms.pokerbros.count, 0);
});
