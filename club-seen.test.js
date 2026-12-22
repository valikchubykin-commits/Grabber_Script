"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const seen = require("./club-seen");

const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.parse("2026-12-14T12:00:00.000Z");

function club(id, cashPlayers, mttPlayers) {
  return {
    id,
    cash: cashPlayers.map((players, index) => ({ id: id + "-c" + index, players })),
    mtt: mttPlayers.map((players, index) => ({ id: id + "-m" + index, players })),
  };
}

test("first sight of a room marks current clubs as old", () => {
  const store = { rooms: {} };
  const first = seen.observeClubs(store, "xpoker", ["1", "2"], NOW);
  assert.deepEqual(first.fresh, []);
  assert.equal(seen.isNew(store.rooms.xpoker.clubs["1"], NOW), false);
  assert.equal(seen.daysLeft(store.rooms.xpoker.clubs["1"], NOW), 0);
  const second = seen.observeClubs(store, "xpoker", ["1", "2", "3"], NOW);
  assert.deepEqual(second.fresh, ["3"]);
  assert.equal(seen.isNew(store.rooms.xpoker.clubs["3"], NOW), true);
  assert.equal(seen.daysLeft(store.rooms.xpoker.clubs["3"], NOW), 7);
});

test("the new mark lasts under 7 days and then disappears", () => {
  const entry = { firstSeen: new Date(NOW - 6 * DAY).toISOString(), auto: false };
  assert.equal(seen.isNew(entry, NOW), true);
  assert.equal(seen.daysLeft(entry, NOW), 1);
  const expired = { firstSeen: new Date(NOW - 7 * DAY).toISOString(), auto: false };
  assert.equal(seen.isNew(expired, NOW), false);
  assert.equal(seen.daysLeft(expired, NOW), 0);
  const almost = { firstSeen: new Date(NOW - (7 * DAY - 1)).toISOString(), auto: false };
  assert.equal(seen.isNew(almost, NOW), true);
});

test("auto-add turns on cash and MTT only for clubs just discovered, and only when enabled", () => {
  const clubs = [club("1", [2, 3], [4]), club("2", [5], []), club("9", [1], [1])];
  const picks = { "9": { cash: true, mtt: false } };
  const off = seen.applyAuto(picks, clubs, ["1", "2"], false);
  assert.equal(off.clubsAdded, 0);
  assert.deepEqual(off.picks, { "9": { cash: true, mtt: false } });
  const on = seen.applyAuto(picks, clubs, ["1", "2"], true);
  assert.deepEqual(on.addedIds, ["1", "2"]);
  assert.equal(on.cashTables, 3);
  assert.equal(on.mttTables, 1);
  assert.equal(on.accounts, 2 + 3 + 4 + 5);
  assert.deepEqual(on.picks["1"], { cash: true, mtt: true });
  assert.deepEqual(on.picks["2"], { cash: true, mtt: false });
  assert.deepEqual(on.picks["9"], { cash: true, mtt: false });
  assert.deepEqual(picks, { "9": { cash: true, mtt: false } });
});

test("add everything can be undone back to the exact previous picks", () => {
  const clubs = [club("1", [2], [4]), club("2", [], [6, 1]), club("3", [8], [])];
  const before = { "1": { cash: true, mtt: false }, "3": { cash: true, mtt: false } };
  const plan = seen.addAll(clubs, before, { cash: true, mtt: true });
  assert.equal(plan.clubsAdded, 2);
  assert.deepEqual(plan.addedIds, ["1", "2"]);
  assert.equal(plan.cashTables, 0);
  assert.equal(plan.mttTables, 3);
  assert.equal(plan.accounts, 4 + 6 + 1);
  assert.deepEqual(plan.picks["1"], { cash: true, mtt: true });
  assert.deepEqual(plan.picks["2"], { cash: false, mtt: true });
  assert.deepEqual(seen.clonePicks(before), before);
  const cashOnly = seen.addAll(clubs, before, { cash: true, mtt: false });
  assert.equal(cashOnly.clubsAdded, 0);
  assert.deepEqual(cashOnly.picks, before);
  assert.equal(seen.pendingCount(clubs, plan.picks), 0);
  assert.equal(seen.pendingCount(clubs, before), 2);
});

test("room totals follow the checked kinds", () => {
  const clubs = [club("1", [2, 2], [3]), club("2", [4], [])];
  const seenMap = {
    "1": { firstSeen: new Date(NOW).toISOString(), auto: true },
    "2": { firstSeen: new Date(NOW - 8 * DAY).toISOString(), auto: false },
  };
  const stats = seen.roomStats(clubs, { "1": { cash: true, mtt: false } }, seenMap, NOW);
  assert.deepEqual(stats, { total: 2, inParser: 1, cashTables: 2, mttTables: 0, accounts: 4, fresh: 1 });
});
