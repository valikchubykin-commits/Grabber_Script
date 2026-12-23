"use strict";
(()=>{
  const update=document.getElementById("grab-update");
  const back=document.getElementById("grab-back");
  const status=document.getElementById("grab-status");
  let current, pending=false, retries=0, startup=0;
  const show=text=>{status.hidden=!text;status.textContent=text;};
  async function refresh(){
    try {
      const res=await fetch("/api/update",{cache:"no-store",signal:AbortSignal.timeout(4000)});
      if(!res.ok)throw Error();
      const state=await res.json();
      retries=0;
      if(pending && !state.busy && current!==state.instanceId){location.reload();return;}
      current=state.instanceId;
      pending=!!state.busy;
      update.disabled=!state.enabled||pending;
      back.hidden=!state.rollback;
      back.disabled=pending;
      update.textContent=pending?"Обновление…":"Обновить скрипт";
      update.title="Grabber_Script · main"+(state.version?" · "+state.version:"");
      show(!state.enabled?"Для обновлений запустите сервер через run-admin.bat.":(state.message||"")+(state.version?" · "+state.version:""));
      if(pending || (!state.enabled && ++startup<3)) setTimeout(refresh,1000);
    }catch{
      if(++retries<110){
        show("Ожидаю сервер…");
        setTimeout(refresh,1000);
      }else show("Сервер не ответил. Проверьте окно table parser и запустите run-admin.bat.");
    }
  }
  async function run(action){
    if(pending)return;
    if(action==="rollback"&&!confirm("Вернуть предыдущий код? Текущие настройки и история останутся на месте."))return;
    update.disabled=back.disabled=pending=true;
    show("Подготовка…");
    try{
      const res=await fetch("/api/update?action="+action,{method:"POST",headers:{"X-Grabber-Action":"local"}});
      if(!res.ok){pending=false;show("Команда недоступна. Обновите страницу.");update.disabled=back.disabled=false;return;}
    }catch{}
    setTimeout(refresh,700);
  }
  update.onclick=()=>run("update");
  back.onclick=()=>run("rollback");
  refresh();
})();
