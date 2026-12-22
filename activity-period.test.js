"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const P = require("./activity-period");
const store = require("./activity-store");
const start = Date.parse("2026-12-27T21:00:00Z"); // Monday in Moscow
const row = (t, cash) => ({ t, cash, players: cash * 4, mtt: 2, limits: {}, games: {} });
const view = {
  asOf: start + 10*P.DAY + P.HOUR,
  history: [
    row(start-7*P.DAY, 5), row(start-1*P.HOUR, 100), row(start, 10),
    row(start+2*P.HOUR, 0), row(start+6*P.DAY+23*P.HOUR, 8),
    row(start+7*P.DAY, 42),
  ],
};

test("calendar weeks run from Moscow Monday to Sunday, including at New Year", () => {
  const p = P.build(view, {range:"week", week:start});
  assert.equal(p.points.length, 168);
  assert.equal(p.days.length, 7);
  assert.equal(p.days[0].t, start);
  assert.equal(p.title, "28.12.2026 — 03.01.2027");
  assert.equal(p.stats.cash, 6);
  assert.equal(p.stats.count, 3);
  assert.equal(p.points.at(-1).cash, 8);
  assert.equal(p.pairs, 2); // Monday 00:00 and Sunday 23:00
  assert.ok(Math.abs(p.delta - ((10 + 8) / (5 + 100) - 1) * 100) < 1e-8);
  assert.equal(p.stats.peak, 10);
  assert.equal(p.stats.exact, false);
});

test("calendar day omits gaps from averages but retains a measured zero", () => {
  const day = P.build(view, {range:"day", day:start});
  assert.equal(day.points.length, 24);
  assert.equal(day.points[1].cash, null);
  assert.equal(day.points[2].cash, 0);
  assert.equal(day.stats.cash, 5);
  assert.equal(day.stats.avg, 4);
  assert.equal(day.stats.count, 2);
  assert.equal(P.build(view,{day:start+P.DAY}).stats.cash,null);
});

test("rolling week includes today and six preceding dates", () => {
  const p = P.build(view, {range:"week",week:"rolling"});
  assert.equal(p.start,start+4*P.DAY);
  assert.equal(p.end,start+11*P.DAY);
  assert.equal(p.stats.count,2);
  assert.equal(P.monday(view.asOf),start+7*P.DAY);
});

test("export is scoped to the chosen week or date and escapes the label", () => {
  const week = store.renderExportHtml(view, "<Room>", {range:"week",start});
  assert.match(week,/&lt;Room&gt;/);
  assert.match(week,/03.01.2027 23:00/);
  assert.doesNotMatch(week,/04.01.2027/);
  const day = store.renderExportHtml(view, "Room", {range:"day",start});
  assert.match(day,/28.12.2026 02:00<\/td><td>0/);
  assert.doesNotMatch(day,/29.12.2026/);
});

test("history includes hourly game and limit breakdowns and the actual peak time", (t) => {
  const db=store.openDb(":memory:");
  t.after(()=>db.close());
  const app="xpoker",now=start+150000;
  const table={club:"11",league:"2",gameType:"NLH",bb:2,playerCount:3};
  store.recordSnapshots(db,store.buildSnapshots(app,[table,table],now-10000));
  store.recordSnapshots(db,store.buildSnapshots(app,[table],now));
  const data=store.queryActivity(db,{app,scope:"room",now});
  const p=P.build(data,{range:"day"});
  assert.equal(p.stats.peakAt,now-10000);
  assert.equal(p.stats.peak,2);
  assert.equal(p.points[0].games.NLH,1);
  assert.equal(p.points[0].limits["1/2"],1);
  assert.equal(p.stats.cash,1);
});

test("empty history has a valid picker and no invented readings",()=>{
  const p=P.build({asOf:view.asOf,history:[]},{range:"week"});
  assert.equal(p.dates.length,1);
  assert.equal(p.stats.count,0);
  assert.equal(p.stats.peak,null);
  assert.equal(p.stats.players,null);
  assert.equal(p.delta,null);
});
