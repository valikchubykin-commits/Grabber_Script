"use strict";
// Stable launcher. Only application files are switched, never this running process.
const fs = require("node:fs");
const path = require("node:path");
const {randomUUID} = require("node:crypto");
const {fork} = require("node:child_process");
const {promisify} = require("node:util");
const {once} = require("node:events");
const {Script} = require("node:vm");
const {readObject,writeAtomic} = require("./state-files");

const REPO = "valikchubykin-commits/Grabber_Script";
const files = [
  "admin-app.js","theme.css","sidebar.js","update-ui.js","xpoker-mtt.js","activity-store.js",
  "activity-view.js","activity-period.js","activity.css","club-seen.js","pick-queue.js",
  "parser.js","report-store.js","seating.js","sheet-sync.js","state-files.js","bros-alerts.js",
  "logos/xpoker.png","logos/pokerbros.png","logos/clubgg.png","logos/pokerman.png"
];
function read(dir,name) {
  const file=path.join(dir,name);
  if (!fs.lstatSync(file).isFile() || (name.includes("/") && !fs.lstatSync(path.dirname(file)).isDirectory()))
    throw Error("Недопустимый файл в сборке");
  return fs.readFileSync(file);
}
function validate(dir) {
  for (const name of files) {
    const content=read(dir,name);
    if (!content.length) throw Error("Пустой файл");
    if (name.endsWith(".js")) new Script(content.toString(),{filename:name});
  }
  if (!read(dir,"admin-app.js").includes("grabber-ready-v1")) throw Error("Несовместимая версия");
}
function copyCode(from,to) {
  for (const name of files) writeAtomic(path.join(to,name),read(from,name));
}
function sameCode(from,to) {
  return files.every(name=>read(from,name).equals(read(to,name)));
}
async function download(dir,request=fetch) {
  const signal=AbortSignal.timeout(180000);
  async function get(url,limit) {
    const response=await request(url,{signal,redirect:"error",credentials:"omit"});
    if (!response.ok || !response.body) throw Error("HTTP "+response.status);
    const chunks=[];
    let size=0;
    for await (const chunk of response.body) {
      size+=chunk.length;
      if(size>limit) throw Error("File too large");
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }
  // Pin every file to one immutable commit even if main moves during download.
  const {sha}=JSON.parse(await get("https://api.github.com/repos/"+REPO+"/commits/main",4194304));
  if(typeof sha!=="string" || !/^[a-f0-9]{40}$/.test(sha)) throw Error("Invalid commit");
  for(const name of files) {
    const data=await get("https://raw.githubusercontent.com/"+REPO+"/"+sha+"/"+name,8388608);
    if(name.endsWith(".png") && !data.subarray(0,8).equals(Buffer.from("89504e470d0a1a0a","hex")))
      throw Error("Invalid PNG");
    writeAtomic(path.join(dir,name),data);
  }
  return sha;
}
function backupData(root,folder) {
  const out=path.join(root,"output");
  if (!fs.existsSync(out)) return;
  for (const f of fs.readdirSync(out,{withFileTypes:true})) {
    if (!f.isFile() || !/\.(?:json|sqlite(?:-wal|-journal)?)$/i.test(f.name)) continue;
    fs.copyFileSync(path.join(out,f.name),path.join(folder,f.name),fs.constants.COPYFILE_EXCL);
  }
}
function manager(root, fetchVersion=download, timeout=90000) {
  const base=path.join(root,"output",".updates");
  fs.mkdirSync(base,{recursive:true});
  const stateFile=path.join(base,"state.json");
  let state=readObject(stateFile,{version:"",previous:null});
  function persist(next) {
    writeAtomic(stateFile,JSON.stringify(next));
    state=next;
  }
  function folder(id) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Неверная копия");
    return path.join(base,id);
  }
  let child, busy=false, message="", failed=false;
  function status(){
    return {enabled:true,busy,message,failed,version:state.version.slice(0,8),rollback:!!state.previous};
  }
  function broadcast(){
    if(child?.connected) child.send({updateState:status()},()=>{});
  }
  function progress(text){ message=text;broadcast(); }
  function boot(){
    return new Promise((resolve,reject)=>{
      const server=fork(path.join(root,"admin-app.js"),[],{cwd:root,windowsHide:true,
        env:{...process.env,GRABBER_RUNNER:"1"}});
      child=server;
      const timer=setTimeout(()=>reject(Error("Таймаут запуска")),timeout);
      server.on("message",m=>{
        if (server!==child) return;
        if (m==="grabber-ready-v1") {
          clearTimeout(timer);
          broadcast();
          resolve();
        } else if (m==="update" || m==="rollback") change(m).catch(err=>{
          console.error("Ошибка восстановления. Запустите run-admin.bat.",err.message);
          process.exitCode=1;
        });
      });
      server.once("error",err=>{ clearTimeout(timer);reject(err); });
      server.once("exit",()=>{
        clearTimeout(timer);
        reject(Error("Сервер завершился"));
        if (child===server) child=null;
      });
    });
  }
  async function stop(){
    const server=child;
    if(!server || server.exitCode!==null) return;
    const exited=once(server,"exit");
    const timer=setTimeout(()=>server.kill(),10000);
    if(server.connected)server.send("grabber-stop",()=>{});
    else server.kill();
    try { await exited; } finally { clearTimeout(timer); }
  }
  function restore(){
    const dir=folder(state.pending);
    validate(dir);
    copyCode(dir,root);
    persist({...state,pending:null});
  }
  async function start(){
    if(state.pending) {
      restore();
      message="Восстановлена версия до прерванного обновления.";
    }
    try { await boot(); } catch(err) { await stop(); throw err; }
  }
  async function change(action){
    if(busy || (action==="rollback" && !state.previous)) return;
    busy=true;failed=false;
    const rollback=action==="rollback";
    const staging=folder(randomUUID());
    let stopped=false;
    try {
      progress(rollback?"Проверяю резервную копию…":"Получаю main с GitHub. Загружаю файлы программы…");
      const candidate=rollback?folder(state.previous.id):staging;
      let version;
      try { version=rollback?state.previous.version:await fetchVersion(staging); }
      catch(e){
        throw Error("Не удалось скачать main. Проверьте соединение с GitHub и доступность репозитория. Текущая версия сохранена.");
      }
      try { validate(candidate); }
      catch { throw Error("Сборка неполная или несовместима. Код не изменён."); }
      if(sameCode(root,candidate)) {
        persist({...state,version});
        message="Уже установлена эта версия.";
        return;
      }
      progress("Сохраняю текущую версию и данные…");
      const previous={id:randomUUID(),version:state.version};
      const backup=folder(previous.id);
      copyCode(root,backup);
      validate(backup);
      progress("Перезапускаю сервер…");
      await stop();
      stopped=true;
      backupData(root,backup);
      persist({...state,pending:previous.id});
      copyCode(candidate,root);
      await boot();
      persist({version,previous});
      message=rollback?"Предыдущая версия восстановлена. Данные сохранены.":"Обновление установлено. Данные сохранены.";
    } catch(e) {
      failed=true;
      message=stopped?"Обновление не запустилось. Восстановлена исходная версия.":e.message;
      if(stopped) {
        await stop();
        if(state.pending)restore();
        await boot();
      }
    } finally {
      busy=false;
      broadcast();
      if(!rollback)fs.rm(staging,{recursive:true,force:true,maxRetries:3},()=>{});
    }
  }
  return {start,stop,change,status};
}
module.exports={manager,download,files};
if(require.main===module){
  manager(__dirname).start().catch(e=>{console.error(e.message);process.exitCode=1;});
}
