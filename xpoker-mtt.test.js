"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const xp=require("./xpoker-mtt");
const P=require("./activity-period");
const activity=require("./activity-store");
const id="17978992281485507";
const start=P.midnight(Date.parse("2026-12-21T12:00:00Z"));
function line(at, entries, peak, extra={}) {
  const game={game_kind:4,unique_id:id,game_stage:1,ongoing_player_amount:peak,room_id:42,
    total_entries:entries,game_name:"<KO>",...extra};
  return new Date(at).toISOString()+" INFO  tableList: "+JSON.stringify({code:0,club_id:1,union_id:2,game:[game]})+"\n";
}
function fixture(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"xp-mtt-"));
  const db=xp.openIndex(":memory:");
  t.after(()=>{db.close();fs.rmSync(dir,{recursive:true,force:true});});
  const file=path.join(dir,"pid4565053.20261222_114625.log");
  const read=()=>db.prepare("SELECT * FROM buckets ORDER BY hour").all();
  return {dir,db,file,read,scan:()=>xp.scanFile(db,dir,file)};
}

test("Xpoker reads complete lines once, excludes cash and handles truncation", t=>{
  const {file,read,scan}=fixture(t);
  const partial=line(start+100,10,4);
  fs.writeFileSync(file,line(start,80,20,{game_kind:1})+partial.slice(0,-8));
  scan();
  assert.equal(read().length,0);
  fs.appendFileSync(file,partial.slice(-8));
  assert.equal(scan().changed,true);
  assert.equal(scan().changed,false);
  assert.equal(read()[0].id,id);
  fs.writeFileSync(file,line(start+200,9,3));
  scan();
  assert.deepEqual([read()[0].entries,read()[0].peak],[9,4]);
});

test("Xpoker period deduplicates sources, distinguishes IDs, uses Moscow days and latest entries",t=>{
  const {file,db,dir,scan,read}=fixture(t);
  const at=start+P.DAY;
  fs.writeFileSync(file,line(at-100,50,30)+line(at,70,10)+line(at+1,67,12)+
    line(at+1,5,0,{unique_id:"17978992281485508",game_stage:0}));
  scan();
  const second=path.join(dir,"pid222.20261222_114626.log");
  fs.writeFileSync(second,line(at,70,10));
  xp.scanFile(db,dir,second);
  const view={asOf:at+100,xp:{last:at+1},history:[...new Set(read().map(r=>r.hour))].map(t=>({t,tours:read().filter(r=>r.hour===t)}))};
  const week=P.build(view,{range:"week",week:start});
  assert.deepEqual([week.tours.entries,week.tours.peaks,week.tours.active,week.tours.rows.length],[72,30,1,2]);
  assert.equal(week.tours.rows[1].peak,null);
  assert.equal(week.days[0].mtt,50);
  assert.equal(week.days[1].mtt,72);
  assert.equal(P.build(view,{range:"day",day:at}).tours.peaks,12);
  const html=activity.renderExportHtml(view,"Xpoker",{range:"week",start});
  assert.match(html,/&lt;KO&gt;/);
  assert.ok(html.includes(id));
});

test("Xpoker service preserves HammerFell cash and replaces MTT even without log data",async t=>{
  const {dir,file}=fixture(t);
  const svc=xp.createService(dir,dir);
  const cash={gameType:"NLH",playerCount:4};
  const tables=[cash,{gameType:"MTT",playerCount:999}];
  assert.deepEqual(svc.lobby(tables,Date.now()),[cash]);
  const now=Date.now(),hour=Math.floor(now/P.HOUR)*P.HOUR;
  fs.writeFileSync(file,line(now,19,13));
  const view=scope=>svc.attach({asOf:now,history:[{t:hour,cash:8,mtt:999}],mtt:[{}]},scope,"1");
  try {
    for(const name of ["pid4565053.6649055.20261222_135834.log","pid4565053.-1.20261222_135834.log",
      "pid4565053.6033069.20261222_135207","shell.20261222_114625.log","pid123.log"]) {
      fs.writeFileSync(path.join(dir,name),line(now,999,999));
      assert.throws(()=>svc.configure(path.join(dir,name)));
    }
    fs.writeFileSync(path.join(dir,"pid4565053.20261222_124625"),line(now-1,18,12));
    svc.init();
    for(let i=0;i<100&&view("room").xp.pending;i++) await new Promise(resolve=>setTimeout(resolve,30));
    assert.equal(view("room").xp.files,2);
    assert.equal(view("room").history[0].cash,8);
    assert.equal(view("club").history[0].mtt,19);
    assert.equal(view("union").history[0].mtt,null);
    assert.deepEqual(view("room").mtt,[]);
    assert.equal(svc.lobby(tables,now)[1].playerCount,19);
    assert.throws(()=>svc.configure(path.join(dir,"missing.log")));
  } finally {await svc.stop()}
});
