"use strict";

const ActivityPeriod = (() => {
  const HOUR = 3600000;
  const DAY = HOUR * 24;
  const SHIFT = HOUR * 3;
  const midnight = (t) => Math.floor((t + SHIFT) / DAY) * DAY - SHIFT;
  const weekday = (t) => (new Date(t + SHIFT).getUTCDay() + 6) % 7;
  const monday = (t) => midnight(t) - weekday(t) * DAY;
  const pad = (n) => String(n).padStart(2, "0");
  function date(t, year = false) {
    const d = new Date(t + SHIFT);
    return pad(d.getUTCDate()) + "." + pad(d.getUTCMonth() + 1) + (year ? "." + d.getUTCFullYear() : "");
  }
  function time(t, offset = 180) {
    const d = new Date(t + offset * 60000);
    return pad(d.getUTCHours()) + ":" + pad(d.getUTCMinutes());
  }
  const mean = (values) => values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : null;
  function summarize(rows) {
    const known = rows.filter((row) => row.cash != null);
    const cash = mean(known.map((row) => row.cash));
    const players = mean(known.map((row) => row.players));
    const exact = known.length > 0 && known.every((row) => row.cashMax != null);
    const key = exact ? "cashMax" : "cash";
    const peak = known.reduce((best, row) => !best || row[key] > best[key] ? row : best, null);
    return {
      count: known.length, cash, players, mtt: mean(rows.map(row=>row.mtt).filter(n=>n!=null)),
      avg: cash ? players / cash : null, peak: peak && peak[key],
      peakAt: peak && (exact ? peak.peakAt ?? peak.t : peak.t), exact,
    };
  }
  function tournamentTotals(points) {
    const map = new Map();
    for (const point of points) for (const r of point.tours || []) {
      const old = map.get(r.id);
      if (!old) { map.set(r.id, {...r}); continue; }
      const peak = r.peak != null && (old.peak == null || r.peak > old.peak ||
        (r.peak === old.peak && r.peakAt < old.peakAt)) ? r : old;
      map.set(r.id, {...(r.at > old.at ? r : old), peak:peak.peak, peakAt:peak.peakAt});
    }
    const rows = [...map.values()].sort((a,b)=>(b.peak??-1)-(a.peak??-1) || b.entries-a.entries);
    const sum = key => rows.some(r=>r[key]!=null) ? rows.reduce((n,r)=>n+(r[key]??0),0) : null;
    const activeEntries = rows.reduce((n,r)=>n+(r.peak == null ? 0 : r.entries),0);
    return {rows, activeEntries, entries:sum("entries"), peaks:sum("peak"), active:rows.filter(r=>r.peak!=null).length};
  }

  function tournamentTable(tours) {
    const esc = value => String(value).replaceAll("&","&amp;").replaceAll("<","&lt;").replaceAll(">","&gt;");
    const stamp = at => at == null ? "—" : date(at) + " · " + time(at);
    const rows = tours.rows.map(r=>'<tr><td>'+esc(r.name)+'<small>Room '+esc(r.room)+' · ID '+esc(r.id)+'</small></td><td>'+esc(r.club)+
      '</td><td><strong>'+(r.peak??"—")+'</strong></td><td>'+stamp(r.peakAt)+'</td><td>'+r.entries+'</td><td>'+stamp(r.at)+'</td></tr>');
    return '<table class="xp-tours"><thead><tr><th>Турнир</th><th>Клуб</th><th>Пик в игре</th><th>Время пика</th><th>Входы</th><th>Последний снимок</th></tr></thead><tbody>'+rows.join("")+'</tbody></table>';
  }

  function build(view, state) {
    const today = midnight(Math.max(view.asOf, view.xp?.last || 0));
    const source = new Map(view.history.map((row) => [row.t, row]));
    const oldest = midnight(view.history[0]?.t ?? today);
    const weeks = [];
    const dates = [];
    for (let t = today; t >= oldest; t -= DAY) dates.push(t);
    for (let t = monday(today); t >= monday(oldest); t -= 7 * DAY) weeks.push(t);
    const week = state.range === "week";
    const weekStart = weeks.includes(state.week) ? state.week : today - 6 * DAY;
    const start = week ? weekStart : dates.includes(state.day) ? state.day : today;
    const end = start + (week ? 7 : 1) * DAY;
    const step = end - start;
    const points = [];
    const pairs = [];
    for (let t = start; t < end; t += HOUR) {
      const row = source.get(t);
      const prev = source.get(t - step);
      points.push({ t, cash: null, players: null, mtt: null, ...row, previous: prev?.players ?? null });
      if (row?.cash != null && prev?.cash != null) pairs.push([row.cash, prev.cash]);
    }
    const days = [];
    for (let i = 0; i < points.length; i += 24) {
      const rows = points.slice(i, i + 24);
      const day = { t: rows[0].t, rows, ...summarize(rows) };
      if (view.xp) day.mtt = tournamentTotals(rows).entries;
      days.push(day);
    }
    const before = mean(pairs.map((p) => p[1]));
    const delta = before ? (mean(pairs.map((p) => p[0])) / before - 1) * 100 : null;
    return { tours:view.xp ? tournamentTotals(points) : null, week, today, oldest, weeks, dates, start, end, days, points, delta,
      pairs: pairs.length, stats: summarize(points), hasSnapshot: view.scannedAt >= start && view.scannedAt < end,
      title: week ? date(start, date(start, true).slice(-4) !== date(end - DAY, true).slice(-4)) + " — " + date(end - DAY, true) : date(start, true) };
  }
  return { build, tournamentTable, tournamentTotals, summarize, mean, midnight, monday, weekday, date, time, HOUR, DAY };
})();
if (typeof module !== "undefined") module.exports = ActivityPeriod;
