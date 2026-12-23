"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {manager,files}=require("./server-runner");

test("update, same release, rollback and failed boot preserve local data",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"grabber-test-"));
  const put=(dir,name,text)=>{
    const file=path.join(dir,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,text);
  };
  function build(dir,version){
    for(const name of files)put(dir,name,"// "+version);
    put(dir,"admin-app.js",'process.on("message",()=>process.exit(0));'+
      (version==="bad"?'process.exit(1);':'')+'process.send("grabber-ready-v1");');
  }
  const read=file=>fs.readFileSync(path.join(root,file),"utf8");
  build(root,"one");
  put(root,"output/activity.sqlite","history");
  put(root,"output/admin-access.json","settings");
  put(root,"cash/.env","local");
  let version="two";
  const m=manager(root,async dir=>{
    build(dir,version);
    put(dir,"output/activity.sqlite","remote");
    put(dir,"cash/.env","remote");
    if(version==="missing")fs.unlinkSync(path.join(dir,"admin-app.js"));
    return version;
  },5000);
  t.after(async()=>{await m.stop();fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:100})});
  await m.start();
  await m.change("update");
  assert.equal(read("theme.css"),"// two");
  assert.ok(m.status().rollback);
  const old=JSON.parse(read("output/.updates/state.json")).previous;
  assert.equal(read("output/.updates/"+old.id+"/activity.sqlite"),"history");
  await m.change("update");
  assert.equal(JSON.parse(read("output/.updates/state.json")).previous.id,old.id);
  put(root,"output/activity.sqlite","history+new");
  await m.change("rollback");
  assert.equal(read("theme.css"),"// one");
  for(version of ["bad","missing"]){
    await m.change("update");
    assert.ok(m.status().failed);
    assert.equal(read("theme.css"),"// one");
    assert.equal(read("output/activity.sqlite"),"history+new");
    assert.equal(read("output/admin-access.json"),"settings");
    assert.equal(read("cash/.env"),"local");
  }
});

test("public update uses one commit without credentials and rejects missing files",async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"public-update-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const {download}=require("./server-runner");
  const sha="a".repeat(40);
  let i=0;
  assert.equal(await download(root,async (url,options)=>{
    assert.equal(options.credentials,"omit");
    if(url.startsWith("https://api.github.com/")) return Response.json({sha});
    const name=files[i++];
    assert.equal(url,"https://raw.githubusercontent.com/valikchubykin-commits/Grabber_Script/"+sha+"/"+name);
    return new Response(fs.readFileSync(path.join(__dirname,name)));
  }),sha);
  assert.equal(i,files.length);
  for(const name of files) assert.deepEqual(fs.readFileSync(path.join(root,name)),fs.readFileSync(path.join(__dirname,name)));
  await assert.rejects(download(root,async()=>Response.json({sha:"main"})),/Invalid commit/);
  await assert.rejects(download(root,async url=>url.includes("api.github.com")?Response.json({sha}):new Response(null,{status:404})),/HTTP 404/);
});
