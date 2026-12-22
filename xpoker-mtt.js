"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { Worker, isMainThread, workerData, parentPort } = require("node:worker_threads");
const { readObject, writeAtomic } = require("./state-files");
const { HOUR, DAY } = require("./activity-period");
const pattern = /^pid\d+\.\d{8}_\d{6}(?:\.log)?$/i;
const maxLine = 8 * 1024 * 1024;

function parseLine(line, add) {
  const prefix = line.slice(0, 110);
  const list = prefix.includes(" tableList: ");
  if (!list && !prefix.includes("Decoded: pk.GetUserClubMttListRSP ")) return;
  const at = Date.parse(line.slice(0, 24));
  if (!Number.isFinite(at)) return;
  const data = JSON.parse(line.slice(line.indexOf("{")));
  if (data.code !== 0) return;
  const games = list ? data.game : data.games;
  if (!Array.isArray(games)) return;
  for (const item of games) {
    const g = list ? item : item?.game;
    if (!g || (list && ![4, 7].includes(g.game_kind))) continue;
    // Xpoker IDs exceed Number.MAX_SAFE_INTEGER. Never coerce them to numbers.
    if (typeof g.unique_id !== "string" || !/^\d+$/.test(g.unique_id) || g.unique_id === "0") continue;
    const club = String((list ? data : item).club_id || "");
    if (!club || !Number.isSafeInteger(g.total_entries) || g.total_entries < 0) continue;
    const peak = g.game_stage === 1 && Number.isSafeInteger(g.ongoing_player_amount)
      && g.ongoing_player_amount >= 0 ? g.ongoing_player_amount : null;
    add({ id:g.unique_id, club, league:String(data.union_id || ""), superId:String(g.super_union_id || data.super_union_id || ""),
      room:String(g.room_id || ""), name:String(g.game_name || g.room_id || g.unique_id).slice(0,180),
      hour:Math.floor(at / HOUR) * HOUR, at, entries:g.total_entries, peak, peakAt:peak == null ? null : at });
  }
}

function openIndex(file) {
  const {DatabaseSync} = require("node:sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;" +
    "CREATE TABLE IF NOT EXISTS cursors(source TEXT,file TEXT,identity TEXT,pos INTEGER,errors INTEGER,PRIMARY KEY(source,file));" +
    "CREATE TABLE IF NOT EXISTS buckets(source TEXT,id TEXT,hour INTEGER,club TEXT,league TEXT,superId TEXT,room TEXT,name TEXT,at INTEGER,entries INTEGER,peak INTEGER,peakAt INTEGER,PRIMARY KEY(source,id,hour));");
  return db;
}

function scanFile(db, source, file) {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    const identity = [stat.dev,stat.ino,stat.birthtimeMs].join("/");
    const old = db.prepare("SELECT * FROM cursors WHERE source=? AND file=?").get(source,file);
    const resume = old?.identity === identity && old.pos <= stat.size;
    let pos = resume ? old.pos : 0, errors = resume ? old.errors : 0;
    if (pos === stat.size && resume) return {errors,changed:false};
    const write = db.prepare("INSERT INTO buckets VALUES(?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,id,hour) DO UPDATE SET " +
      "league=coalesce(nullif(excluded.league,''),league),superId=coalesce(nullif(excluded.superId,''),superId)," +
      "entries=CASE WHEN excluded.at>at OR (excluded.at=at AND excluded.entries>entries) THEN excluded.entries ELSE entries END," +
      "name=CASE WHEN excluded.at>at THEN excluded.name ELSE name END, at=max(at,excluded.at)," +
      "peakAt=CASE WHEN peak IS NULL OR excluded.peak>peak OR (excluded.peak=peak AND excluded.peakAt<peakAt) THEN excluded.peakAt ELSE peakAt END," +
      "peak=CASE WHEN peak IS NULL OR excluded.peak>peak THEN excluded.peak ELSE peak END");
    const save = db.prepare("INSERT OR REPLACE INTO cursors VALUES(?,?,?,?,?)");
    const chunk = Buffer.allocUnsafe(512 * 1024);
    let pending = Buffer.alloc(0), skipping = false, cursor = pos, changed = false;
    const markers = [" tableList: ", "Decoded: pk.GetUserClubMttListRSP "].map(s=>Buffer.from(s));
    while (cursor < stat.size) {
      const n = fs.readSync(fd,chunk,0,Math.min(chunk.length,stat.size-cursor),cursor);
      if (!n) break;
      cursor += n;
      const buf = pending.length ? Buffer.concat([pending,chunk.subarray(0,n)]) : chunk.subarray(0,n);
      let start = 0, end;
      const batch = [];
      while ((end=buf.indexOf(10,start)) !== -1) {
        const line = buf.subarray(start,end);
        start=end+1;
        if (skipping || line.length>maxLine) { skipping=false; errors++; continue; }
        if (!markers.some(m=>line.subarray(0,110).includes(m))) continue;
        try { parseLine(line.toString("utf8"), r=>batch.push(r)); }
        catch { errors++; }
      }
      pending = Buffer.from(buf.subarray(start));
      if (pending.length>maxLine || skipping) { skipping=true; pending=Buffer.alloc(0); }
      if (!start) continue;
      pos=cursor-buf.length+start;
      db.exec("BEGIN");
      try {
        for (const r of batch) write.run(source,r.id,r.hour,r.club,r.league,r.superId,r.room,r.name,r.at,r.entries,r.peak,r.peakAt);
        save.run(source,file,identity,pos,errors);
        db.exec("COMMIT");
      } catch (e) { db.exec("ROLLBACK"); throw e; }
      changed ||= batch.length>0;
    }
    return { errors,changed };
  } finally { fs.closeSync(fd); }
}

function filesAt(source) {
  if (!fs.statSync(source).isDirectory()) {
    if (!pattern.test(path.basename(source)) || !fs.statSync(source).isFile()) throw Error("file");
    return [source];
  }
  return fs.readdirSync(source,{withFileTypes:true}).filter(e=>e.isFile() && pattern.test(e.name))
    .map(e=>path.join(source,e.name));
}

function run({source, database}) {
  const db = openIndex(database);
  let initial = true;
  function tick() {
    let errors=0, failed=0, files=[], changed=initial;
    try {
      try { files=filesAt(source); }
      catch {
        parentPort.postMessage({error:"Папка логов недоступна или имя файла не подходит. Проверьте путь и права чтения на сервере."});
        return;
      }
      for (const file of files) {
        try {
          const info=scanFile(db,source,file);
          errors+=info.errors;
          changed ||= info.changed;
        } catch { failed++; }
      }
      const cutoff=Date.now()-60*DAY;
      db.prepare("DELETE FROM buckets WHERE hour<?").run(cutoff);
      const rows=changed ? db.prepare("SELECT id,hour,club,league,superId,room,name,at,entries,peak,peakAt FROM buckets WHERE source=? ORDER BY hour,at").all(source) : undefined;
      parentPort.postMessage({files:files.length,failed,errors,rows,checked:Date.now()});
      initial=false;
    } catch { parentPort.postMessage({error:"Не удалось прочитать источник или индекс MTT"}); }
  }
  tick();
  setInterval(tick,30000);
}
if (!isMainThread && workerData?.xpoker) run(workerData);

function createService(defaultSource, out) {
  const config = path.join(out,"xpoker-source.json");
  let worker, rows=[], status={pending:true}, source=defaultSource;
  function start(next) {
    const instance=new Worker(__filename,{workerData:{xpoker:true,source:next,database:path.join(out,"xpoker-mtt.sqlite")}});
    if (worker) worker.terminate();
    worker=instance;
    if (next!==source) rows=[];
    source=next;
    status={pending:true};
    instance.on("message",msg=>{
      if (worker!==instance) return;
      const {rows:updated,...info}=msg;
      if (updated) rows=updated;
      status=info;
    });
    instance.on("error",()=>{ if (worker===instance) status={error:"Не удалось запустить индекс MTT"}; });
    instance.unref();
  }
  return {
    init(){
      fs.mkdirSync(out,{recursive:true});
      start(readObject(config,{}).source || defaultSource);
    },
    configure(value){
      const input=String(value||"").trim().replace(/^"|"$/g,"");
      if (!path.isAbsolute(input) || /^[\\/]{2}/.test(input)) throw Error("Укажите полный локальный путь к папке или файлу pid*.log");
      const next=path.resolve(input);
      try { filesAt(next); } catch { throw Error("Проверьте путь и права чтения. Нужна папка или файл вида pid4565053.20261222_114625.log без ID стола"); }
      writeAtomic(config,JSON.stringify({source:next}));
      start(next);
    },
    attach(view,scope,id){
      const key={club:"club",union:"league",super:"superId"}[scope];
      const byHour=new Map(view.history.map(r=>[r.t,{...r,mtt:null}]));
      let last=0;
      for (const r of rows) {
        if (r.hour<view.asOf-60*DAY || (scope!=="room" && (!key || !id || r[key]!==id))) continue;
        const point=byHour.get(r.hour)||{t:r.hour,cash:null,players:null};
        (point.tours ||= []).push(r);
        point.mtt=(point.mtt??0)+r.entries;
        last=Math.max(last,r.at);
        byHour.set(r.hour,point);
      }
      view.history=[...byHour.values()].sort((a,b)=>a.t-b.t);
      for (const list of [view.day,view.week]) for (const point of list||[]) point.mtt=byHour.get(point.t)?.mtt??null;
      view.mtt=[];
      view.xp={source,last,...status};
      return view;
    },
    lobby(tables,now){
      const result=tables.filter(t=>!/MTT/i.test(t.gameType||""));
      const latest=new Map();
      for (const r of rows) if (r.at>=now-15*60000 && r.at<=now+60000) latest.set(r.id,r);
      for (const r of latest.values()) result.push({gameType:"MTT",tableId:r.id,tableName:r.name,club:r.club,
        league:r.league,superLeague:r.superId,playerCount:r.entries});
      return result;
    },
    stop(){ return worker?.terminate(); }
  };
}
module.exports={createService,scanFile,openIndex,parseLine};

