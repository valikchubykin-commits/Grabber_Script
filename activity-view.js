"use strict";

const ActivityView = (() => {
  const P = ActivityPeriod;
  const weekdays = ["Пн", "Вт", "Ср", "Чт", "Пт", "Сб", "Вс"];
  const metrics = { cash: "Кэш-столы", players: "Игроки", mtt: "Входы в МТТ", previous: "Игроки ранее" };
  const modes = { overview: "Обзор", table: "Таблица", heat: "Карта активности" };
  const icons = {
    overview: "M3 3h7v9H3zM14 3h7v5h-7zM3 16h7v5H3zM14 12h7v9h-7z",
    table: "M3 4h18v16H3zM3 9h18M3 14h18M10 9v11",
    heat: "M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z",
    left: "M15 5l-7 7 7 7", right: "M9 5l7 7-7 7", close: "M5 5l14 14M19 5 5 19",
    export: "M12 2v13m-5-5 5 5 5-5M4 15v5h16v-5", calendar: "M3 5h18v16H3zM3 10h18M7 3v4m10-4v4",
    refresh: "M20 9a8.5 8.5 0 1 0 0 6M20 3v6h-6",
  };
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c]);
  const fmt = (n, digits = 1) => n == null ? "—" : n.toLocaleString("ru-RU", { maximumFractionDigits: digits });
  const icon = (key) => '<svg class="ar-ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="' + icons[key] + '"/></svg>';
  const labelDay = (t) => weekdays[P.weekday(t)] + ", " + P.date(t);
  const button = (action, html, title, extra = "") => '<button type="button" data-act="' + action + '" title="' + esc(title) + '" aria-label="' + esc(title) + '" ' + extra + '>' + html + '</button>';
  const pressed = (yes) => 'aria-pressed="' + Boolean(yes) + '"';
  const empty = (text) => '<p class="ar-empty">' + text + '</p>';
  const panel = (heading, content, suffix = "", cls = "") => '<section class="ar-panel ' + cls + '"><div class="ar-heading"><h3>' + heading + '</h3>' + suffix + '</div>' + content + '</section>';
  const metricButtons = (state) => '<div class="ar-group">' + ["cash","players","mtt"].map((id) =>
    button("metric:" + id, metrics[id], metrics[id], pressed(id === state.metric))).join("") + '</div>';

  function controls(p, state) {
    const range = '<div class="ar-group ar-range">' + ["day","week"].map((id) => {
      const label = id === "day" ? "День" : "Неделя";
      return button("range:" + id, label, label, pressed(id === state.range));
    }).join("") + '</div>';
    const options = p.week ? ["rolling", ...p.weeks] : p.dates;
    const selected = p.week ? state.week : p.start;
    const index = Math.max(0, options.indexOf(selected));
    const list = options.map((t, i) => {
      const text = t === "rolling" ? "Последние 7 дней" : p.week ?
        P.date(t) + " — " + P.date(t + 6 * P.DAY, true) :
        weekdays[P.weekday(t)] + ", " + P.date(t, true);
      return '<option value="' + t + '" ' + (i === index ? "selected" : "") + '>' + text + '</option>';
    }).join("");
    const picker = '<div class="ar-date">' +
      button("prev", icon("left"), "Предыдущий период", index >= options.length - 1 ? "disabled" : "") +
      '<label>' + icon("calendar") + '<select data-field="date" aria-label="Выбор периода">' + list + '</select></label>' +
      button("next", icon("right"), "Следующий период", index === 0 ? "disabled" : "") + '</div>';
    return '<div class="ar-controls"><div class="ar-row">' + range + picker + '</div><div class="ar-group ar-modes">' +
      Object.entries(modes).map(([key, title]) => button("mode:" + key, icon(key) + title, title, pressed(state.mode === key))).join("") + '</div></div>';
  }

  function spark(values, color) {
    if (values.filter((v) => v != null).length < 2) return "";
    const max = Math.max(1, ...values);
    let path = "";
    values.forEach((v, i) => {
      if (v == null) return;
      path += (values[i-1] == null ? "M" : "L") + (2 + 96 * i / (values.length - 1)).toFixed(1) + " " + (29 - 26*v/max).toFixed(1);
    });
    return '<svg aria-hidden="true" class="ar-spark" viewBox="0 0 100 32"><path d="' + path + '" stroke="var(--' + color + ')" fill="none" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>';
  }

  function logPanel(p, view) {
    const x=view.xp;
    if (!x) return "";
    const t=p.tours;
    const warnings=[];
    if (x.error) warnings.push(x.error);
    if (x.failed) warnings.push("Файлов с ошибками чтения · "+x.failed);
    if (x.errors) warnings.push("Пропущено повреждённых строк · "+x.errors);
    if (x.last>view.asOf+60000) warnings.push("Время лога опережает часы компьютера. Даты взяты из лога.");
    if (x.last && view.asOf-x.last>900000) warnings.push("Нет свежих данных MTT. Показана сохранённая история.");
    const status=x.pending?"Читаю логи…":("Файлов · "+(x.files||0)+(x.last?" · Последний снимок "+P.date(x.last)+" в "+P.time(x.last)+" МСК":""));
    const source='<details class="xp-source" '+(!x.pending && (!x.files || x.error)?"open":"")+'><summary>Источник логов</summary>'+
      '<label>Папка логов лобби на сервере или один файл<input type="text" data-field="source" autocomplete="off"></label>'+
      button("source","Сохранить и прочитать","Сохранить и прочитать")+'<p role="status"></p>'+
      '<small>Формат · pid4565053.20261222_114625.log. Файлы с ID стола пропускаются. Проверка каждые 30 секунд. Кэш поступает из HammerFell.</small></details>';
    const summary='<div class="xp-summary"><span>Турниры <b>'+t.rows.length+'</b></span><span>С пиком <b>'+t.active+
      '</b></span><span>Входы в них <b>'+fmt(t.active?t.activeEntries:null)+
      '</b></span><span>Сумма пиков <b>'+fmt(t.peaks)+'</b></span><span>Всего входов <b>'+fmt(t.entries)+'</b></span></div>';
    const content=source+warnings.map(s=>'<p class="ar-warning">'+esc(s)+'</p>').join("")+
      (t.rows.length?summary+'<div class="ar-scroll">'+P.tournamentTable(t)+'</div>'+
       '<p class="ar-note">Пик — максимум одновременно играющих за выбранный период. Прочерк означает, что активная игра не наблюдалась. Входы — последний счётчик каждого турнира за период, включая возможные повторы. Каждому ID соответствует одна строка. Число уникальных участников неизвестно.</p>':
       empty(x.pending?"Идёт импорт MTT…":"За этот период и выбранные клубы нет снимков MTT из логов Xpoker."));
    return panel("Турниры MTT · Xpoker",content,"<small>"+status+"</small>","xp-panel");
  }

  function cards(p) {
    const s = p.stats;
    const delta = p.delta == null ? "Нет сравнения" : (p.delta > 0 ? "+" : "") + fmt(p.delta) + "% к прошл" + (p.week ? "ой неделе" : "ому дню");
    const peaks = s.peakAt == null ? "Нет данных" : (p.week ? labelDay(s.peakAt) + " · " : "") + P.time(s.peakAt) + " МСК";
    const data = [
      ["Кэш-столы",fmt(s.cash),delta,"cash"],
      ["Игроки",fmt(s.players),"В среднем за час","players"],
      p.tours ? ["Входы в MTT",fmt(p.tours.entries),"По ID за период",""] : ["Входы в МТТ",fmt(s.mtt),"В среднем за час","mtt"],
      [s.exact ? "Пик кэш-столов" : "Макс. по часам",fmt(s.peak),peaks,""],
      ["Средний стол",fmt(s.avg),"Игроков за столом",""],
    ];
    return '<div class="ar-cards">' + data.map(([title, value, note, key]) =>
      '<section><span>' + title + (key === "cash" ? " · среднее" : "") + '</span><div><strong>' + value + '</strong>' +
      (key ? spark((p.week ? p.days : p.points).map((r) => r[key]), key) : "") + '</div><small ' +
      (key === "cash" && p.delta != null ? 'class="' + (p.delta >= 0 ? "ar-pos" : "ar-neg") + '" title="Сравнение одинаковых часов с данными · ' + p.pairs + '"' : "") +
      '>' + note + '</small></section>').join("") + '</div>';
  }

  function bars(rows, color) {
    if (!rows.length) return empty("Нет данных за этот период");
    const max = Math.max(...rows.map((r) => r.value), 1);
    return '<div class="ar-bars">' + rows.map(({label, value}) =>
      '<div><span title="' + esc(label) + '">' + esc(label) + '</span><i><b style="width:' + (100*value/max) + '%;background:var(--' + color + ')"></b></i><strong>' + fmt(value) + '</strong></div>').join("") + '</div>';
  }
  function limits(rows) {
    const known = rows.filter((r) => r.cash != null && r.limits);
    const totals = new Map();
    for (const row of known) for (const [key, n] of Object.entries(row.limits)) totals.set(key, (totals.get(key) || 0) + n);
    return [...totals].sort((a,b) => b[1] - a[1]).slice(0,8).map(([label,value]) => ({ label, value: value / known.length }));
  }

  function split(p, view) {
    const details = panel("Лимиты", bars(limits(p.points), "cash"), "<small>Среднее число столов</small>");
    const games = Object.entries(p.gameTotals).sort((a,b)=>b[1]-a[1]);
    const sum = games.reduce((s,r)=>s+r[1],0);
    let offset = 0;
    const colors = ["cash","players","mtt","extra","rose","sub"];
    const ring = games.map(([,n],i) => {
      const start = offset;
      offset += 100*n/sum;
      return "var(--" + colors[i%6] + ") " + start + "% " + offset + "%";
    });
    const gamePanel = panel("Типы игр", !sum ? empty("Нет данных о кэш-столах") :
      '<div class="ar-games"><div class="ar-ring" style="background:conic-gradient(' + ring.join(",") + ')"><div><b>' + fmt(p.stats.cash) + '</b><small>в среднем</small></div></div><div>' +
      games.map(([key,n],i) => '<div class="ar-game"><i style="background:var(--' + colors[i%6] + ')"></i>' + esc(key) + '<b>' + fmt(100*n/sum) + '%</b></div>').join("") + '</div></div>',"<small>Доля столов</small>");
    const comparison = panel("Игроки за столами", '<div class="ar-compare">' +
      spark(p.points.map((r)=>r.players),"players") + '<div><strong>' + fmt(p.stats.players) + '</strong><small>Средний онлайн</small></div></div>' +
      '<p class="ar-note">Пик по часам · ' + fmt(p.stats.count ? Math.max(...p.points.map(r=>r.players ?? 0)) : null) +
      '</p><p class="ar-note">В предыдущем периоде · ' + fmt(P.mean(p.points.map(r=>r.previous).filter(n=>n!=null))) +
      '</p>', "<small>Занятые места</small>");
    const mtt = view.xp || !p.hasSnapshot ? "" : panel("МТТ на последнем снимке", !view.mtt.length ? empty("Турниров нет") :
      '<div class="ar-scroll"><table><thead><tr><th>Турнир</th><th>Лимит</th><th>Входы</th></tr></thead><tbody>' +
      view.mtt.map((r)=>'<tr><td>' + esc(r.name) + '</td><td>' + esc(r.stake || "—") + '</td><td>' + fmt(r.entries) + '</td></tr>').join("") +
      '</tbody></table></div>', '<small>' + P.date(view.scannedAt) + " · " + P.time(view.scannedAt) + ' МСК</small>');
    return '<div class="ar-bottom">' + gamePanel + details + comparison + '</div>' + mtt;
  }

  function rangeChart(p, state) {
    const legend = Object.entries(metrics).map(([id,name]) => {
      const label = id === "previous" ? (p.week ? "Игроки · неделей ранее" : "Игроки · днём ранее") : name;
      return button("series:" + id, '<i style="background:var(--' + id + ')"></i>' + label, label, pressed(state.on[id]));
    }).join("");
    const zones = Array.from({length:27}, (_,i) => i-12).map((v) => '<option value="' + v*60 + '" ' + (state.tz2===v*60 ? "selected" : "") + '>UTC' + (v>=0?"+":"") + v + '</option>').join("");
    return panel("Динамика по часам",
      '<div class="ar-legend">' + legend + '</div><div class="ar-plot" tabindex="0" role="group" aria-label="График. Стрелки влево и вправо для просмотра значений"><div class="ar-tip" hidden></div></div>' +
      '<div class="ar-day-links">' + (p.week ? p.days.map((r)=>button("day:"+r.t, labelDay(r.t), "Открыть день " + P.date(r.t), r.t < p.oldest || r.t>p.today ? "disabled":"")).join("") : "") + '</div>',
      '<label class="ar-zone">МСК / <select data-field="zone" aria-label="Второй часовой пояс">' + zones + '</select></label>',"ar-chart-card");
  }

  function drawChart(box,p,state) {
    const w = Math.max(245,Math.floor(box.clientWidth)), h = 254, left = 38, right = w-22, bottom = h-44;
    const points = p.week ? p.points : p.points.slice(0,p.hours);
    const keys = Object.keys(metrics).filter((id) => state.on[id]);
    const ceiling = Math.max(1,...points.flatMap((r)=>keys.map((id)=>r[id]||0)));
    const unit = Math.pow(10,Math.floor(Math.log10(ceiling/4)));
    const tick = Math.max(1, Math.ceil(ceiling / (4*unit))*unit);
    const x = (i) => left+(right-left)*i/Math.max(1,points.length-1);
    const y = (v) => bottom - (bottom-12)*v/(4*tick);
    const styles = getComputedStyle(box);
    const color = (name) => styles.getPropertyValue("--"+name).trim();
    const text = (a,b,t,align="middle") => '<text font-size="11" font-family="Segoe UI, sans-serif" x="'+a+'" y="'+b+'" text-anchor="'+align+'" fill="'+color("sub")+'">'+t+'</text>';
    let svg = '<svg class="ar-svg" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="Активность по часам" viewBox="0 0 '+w+' '+h+'">';
    for(let i=0;i<=4;i++){
      svg+='<path d="M'+left+' '+y(i*tick)+'H'+right+'" stroke="'+color("line")+'"/>'+text(left-9,y(i*tick)+4,fmt(i*tick),"end");
    }
    const stride = p.week ? (w<470?48:24) : Math.max(1,Math.ceil(56*points.length/(right-left)));
    for(let i=0;i<points.length;i+=stride){
      const t=points[i].t;
      svg+=text(x(i),bottom+19,p.week?P.date(t):P.time(t))+text(x(i),bottom+35,P.time(t,state.tz2));
      if(p.week) svg+='<path d="M'+x(i)+' 12V'+bottom+'" stroke="'+color("line")+'" stroke-dasharray="3 5"/>';
    }
    for(const key of keys){
      const c=color(key);
      svg+='<defs><linearGradient id="fill-'+key+'" x1="0" x2="0" y1="0" y2="1"><stop stop-color="'+c+'" stop-opacity=".22"/><stop offset="1" stop-color="'+c+'" stop-opacity="0"/></linearGradient></defs>';
      let segment=[];
      function flush(){
        if(!segment.length)return;
        const first=segment[0][0],last=segment[segment.length-1][0];
        const d="M"+segment.map(([a,b])=>a.toFixed(2)+" "+b.toFixed(2)).join("L");
        if(key!=="previous")svg+='<path d="'+d+'L'+last+' '+bottom+'H'+first+'Z" fill="url(#fill-'+key+')"/>';
        svg+='<path d="'+d+'" fill="none" stroke="'+c+'" stroke-linecap="round" stroke-linejoin="round" stroke-width="2.3" '+(key==="previous"?'stroke-dasharray="4 5"':'')+'/>';
        if(!p.week || segment.length===1)for(const [a,b] of segment)svg+='<circle cx="'+a+'" cy="'+b+'" r="3" fill="'+c+'"/>';
        segment=[];
      }
      points.forEach((r,i)=>{if(r[key]==null)flush();else segment.push([x(i),y(r[key])]);});
      flush();
    }
    if(!points.some((r)=>keys.some((k)=>r[k]!=null)))svg+=text(w/2,105,"Нет данных");
    box.querySelector("svg")?.remove();
    box.insertAdjacentHTML("afterbegin",svg+"</svg>");
    const tip=box.querySelector(".ar-tip");
    let index=0;
    const show=(i)=>{
      index=Math.max(0,Math.min(i,points.length-1));
      const r=points[index];
      tip.hidden=false;
      tip.innerHTML='<b>'+P.date(r.t)+' · '+P.time(r.t)+' МСК</b><br>'+keys.map(k=>metrics[k]+' · '+fmt(r[k])).join("<br>");
      tip.style.left=Math.max(0, Math.min(w-tip.offsetWidth, x(index)+12))+"px";
      box.style.setProperty("--pointer",x(index)+"px");
    };
    tip.hidden=true;
    box.onpointermove=(e)=>show(Math.round((e.clientX-box.getBoundingClientRect().left-left)/(right-left)*(points.length-1)));
    box.onpointerleave=box.onblur=()=>{tip.hidden=true;};
    box.onkeydown=(e)=>{
      if(e.key==="ArrowLeft"||e.key==="ArrowRight"){e.preventDefault();show(index+(e.key==="ArrowLeft"?-1:1));}
    };
  }

  function tableView(p,state) {
    const data=p.week ? p.days : p.points.slice(0,p.hours).map((r)=>({t:r.t,rows:[r],...P.summarize([r])}));
    const headers={t:p.week?"День":"Час МСК",cash:"Столы",players:"Игроки",mtt:"Входы МТТ",avg:"За столом",peak:"Пик столов"};
    if(p.week)headers.count="Часов";
    if(!p.stats.exact)headers.peak="Макс. по часам";
    const sorted=data.slice().sort((a,b)=>{
      const aVal=a[state.sort],bVal=b[state.sort];
      if(aVal==null||bVal==null)return Number(aVal==null)-Number(bVal==null);
      return (aVal-bVal)*state.dir;
    });
    const selected=data.find((r)=>r.t===state.row)||data.reduce((best,r)=>(r.cash??-1)>(best?.cash??-1)?r:best,null)||data[0];
    const max=Math.max(1,...data.map(r=>r.cash||0));
    const head=Object.entries(headers).map(([key,title])=>'<th>'+button("sort:"+key,title+(state.sort===key?(state.dir>0?" ↑":" ↓"):""),"Сортировать · "+title)+'</th>').join("");
    const body=sorted.map((r)=>{
      const title=p.week?labelDay(r.t):P.time(r.t);
      const peak = p.stats.exact || !r.count ? r.peak : Math.max(...r.rows.map(row=>row.cash??0));
      const bar='<span class="ar-meter"><i style="width:'+100*(r.cash||0)/max+'%"></i></span>';
      return '<tr data-row="'+r.t+'" class="'+(r===selected?"ar-current":"")+'"><td>'+button("row:"+r.t,title,"Подробнее · "+title)+'</td><td>'+bar+fmt(r.cash)+'</td><td>'+fmt(r.players)+'</td><td>'+fmt(r.mtt)+'</td><td>'+fmt(r.avg)+'</td><td>'+fmt(peak)+'</td>'+(p.week?'<td>'+r.count+'/24</td>':'')+'</tr>';
    }).join("");
    const title=p.week?labelDay(selected.t):P.time(selected.t)+' МСК';
    const details='<div class="ar-detail"><strong>'+fmt(selected.cash)+'</strong><span>'+(p.week?"столов в среднем":"кэш-столов")+'</span></div>'+
      '<p class="ar-note">Игроки · '+fmt(selected.players)+' &nbsp; МТТ · '+fmt(selected.mtt)+'</p><h4>Столы по лимитам</h4>'+bars(limits(selected.rows),"extra")+
      (p.week && selected.t>=p.oldest && selected.t<=p.today ? button("day:"+selected.t,'Открыть день '+icon("right"),"Открыть день",'class="ar-primary"'):"");
    return '<div class="ar-columns">'+panel(p.week?"Сравнение дней":"Почасовой отчёт",'<div class="ar-scroll"><table><thead><tr>'+head+'</tr></thead><tbody>'+body+'</tbody></table></div>',
      '<small>'+(p.week?(p.tours?"Кэш · среднее за час. MTT · входы по ID за день":"Средние за часы с данными"):"Последний снимок часа")+'</small>',"ar-table-card")+panel(title,details,"","ar-sidecard")+'</div>';
  }

  function heatView(p,state){
    const key=state.metric;
    const rows=p.week?p.days:[0,6,12,18].map((i)=>({t:p.start+i*P.HOUR,rows:p.points.slice(i,i+6)}));
    const known=p.points.filter(r=>r[key]!=null);
    const max=Math.max(1,...known.map(r=>r[key]));
    const top=known.slice().sort((a,b)=>b[key]-a[key]).slice(0,5);
    const selected=p.points.find(r=>r.t===state.cell)||top[0];
    let grid='<div class="ar-grid '+(p.week?'seven':'one')+'">';
    if(p.week)grid+='<span></span>'+Array.from({length:24},(_,i)=>'<span>'+String(i).padStart(2,"0")+'</span>').join("");
    rows.forEach((day,i)=>{
      const title=p.week?labelDay(day.t):["Ночь","Утро","День","Вечер"][i];
      grid+=p.week ? button("day:"+day.t,title,"Открыть "+title,day.t>p.today||day.t<p.oldest?"disabled":""):'<span>'+title+'</span>';
      for(const r of day.rows){
        const value=r[key] ?? null;
        const text=labelDay(r.t)+' · '+P.time(r.t)+' МСК · '+metrics[key]+' '+fmt(value);
        const intensity=value==null?0:8+92*value/max;
        grid+=button("cell:"+r.t,(p.week?"":"<small>"+P.time(r.t)+"</small>")+fmt(value),text,
          'class="ar-cell'+(intensity>57?' ar-strong':'')+'" style="--t:'+intensity+'%" '+(value==null?"disabled":"")+' '+pressed(selected===r));
      }
    });
    grid+="</div>";
    const info=selected?'<div class="ar-readout"><b>'+labelDay(selected.t)+' · '+P.time(selected.t)+' МСК</b><span>Столы <b>'+fmt(selected.cash)+'</b></span><span>Игроки <b>'+fmt(selected.players)+'</b></span><span>Входы МТТ <b>'+fmt(selected.mtt)+'</b></span>'+
      (p.week?button("day:"+P.midnight(selected.t),"Открыть день "+icon("right"),"Открыть день"):"")+'</div>':empty("За этот период данных пока нет");
    const ranking=top.map((r,i)=>button("cell:"+r.t,'<small>0'+(i+1)+'</small><span>'+(p.week?labelDay(r.t)+" · ":"")+P.time(r.t)+'</span><b>'+fmt(r[key])+'</b>',"Показать час",pressed(selected===r))).join("");
    return panel("Активность по часам",'<div class="ar-matrix">'+grid+'</div>'+info,metricButtons(state),"ar-map")+
      '<div class="ar-columns ar-heat-bottom">'+panel("Самые активные часы",'<div class="ar-rank">'+(ranking||"—")+'</div>',"<small>"+metrics[key]+" · МСК</small>")+
      panel("Лимиты в выбранный час",bars(limits(selected?[selected]:[]),"players"))+'</div>';
  }

  async function saveChart(root, title, p, state) {
    const plot=root.querySelector(".ar-svg");
    if(!plot)return;
    const svg=plot.cloneNode(true);
    const {width,height}=plot.viewBox.baseVal;
    svg.setAttribute("width",width);
    svg.setAttribute("height",height);
    const url=URL.createObjectURL(new Blob([new XMLSerializer().serializeToString(svg)],{type:"image/svg+xml"}));
    try {
      const img=new Image();
      img.src=url;
      await img.decode();
      const canvas=document.createElement("canvas");
      canvas.width=width*2; canvas.height=(height+94)*2;
      const ctx=canvas.getContext("2d"),style=getComputedStyle(root);
      ctx.scale(2,2);
      ctx.fillStyle=style.getPropertyValue("--panel");
      ctx.fillRect(0,0,width,height+94);
      ctx.fillStyle=style.color; ctx.font="bold 15px Segoe UI";
      ctx.fillText(title+" · "+p.title,12,21,width-24);
      ctx.font="12px Segoe UI";
      ctx.fillText("МСК / UTC"+(state.tz2>=0?"+":"")+state.tz2/60,12,40);
      Object.keys(metrics).filter(k=>state.on[k]).forEach((k,i)=>{
        ctx.fillStyle=style.getPropertyValue("--"+k);
        ctx.fillText("● "+metrics[k],12+i%2*(width/2),61+Math.floor(i/2)*18,width/2-18);
      });
      ctx.drawImage(img,0,88,width,height);
      download(canvas.toDataURL("image/png"),"activity.png");
    } finally { URL.revokeObjectURL(url); }
  }
  function download(url,name) {
    const link=document.createElement("a");
    link.href=url; link.download=name; link.click();
  }

  function mount(root, view, config) {
    const saved=(key,fallback)=>{try{return localStorage.getItem(key)||fallback;}catch{return fallback;}};
    const remember=(key,value)=>{if(!config.demo)try{localStorage.setItem(key,value);}catch{}};
    const state={ range:config.range||"week", week:config.week??"rolling", day:config.day??P.midnight(view.asOf),
      mode:config.mode||saved("bros-report-mode","overview"), metric:"cash",tz2:Number(saved("bros-tz2","0")),
      on:{cash:true,players:true,mtt:true,previous:false},sort:"t",dir:1, row:null,cell:null };
    if(!Object.hasOwn(modes,state.mode))state.mode="overview";
    let observer, p, poll;
    if (view.xp?.pending && config.reload) poll=setInterval(()=>{
      if(root.querySelector(".xp-source[open]")) return;
      clearInterval(poll);
      config.reload({...state});
    },2000);
    const logo=config.logo?'<img src="'+esc(config.logo)+'" width="34" height="34" alt="">':"";
    function paint(top=false) {
      observer?.disconnect();
      const focus=root.contains(document.activeElement)?document.activeElement.dataset:{};
      const scroll=root.querySelector(".ar-scroll")?.scrollTop||0;
      const left=root.querySelector(".ar-matrix")?.scrollLeft||0;
      p=P.build(view,state);
      p.hours=Math.max(1,Math.min(p.points.length,Math.floor((Math.max(view.asOf,view.xp?.last||0)-p.start)/P.HOUR)+1));
      p.gameTotals=Object.create(null);
      for(const row of p.points)for(const [k,n] of Object.entries(row.games||{}))p.gameTotals[k]=(p.gameTotals[k]||0)+n;
      const stale=view.stale||!view.scannedAt||view.asOf-view.scannedAt>900000;
      const status=config.demo?"Демо":!view.scannedAt?(view.xp?"Кэш · нет снимков":"Нет снимков"):(stale?"Данные устарели · ":"Снимок ")+P.date(view.scannedAt)+" · "+P.time(view.scannedAt);
      const head='<header class="ar-head"><div class="ar-identity">'+logo+'<div><h2 id="act-title">'+esc(config.title)+'</h2><small>'+esc(config.subtitle)+' · '+status+'</small></div></div><div class="ar-actions">'+
        (config.reload?button("reload",icon("refresh"),"Перечитать отчёт"):"")+
        (config.legacy?'<a href="'+esc(config.legacy)+'">Выгрузка румы</a>':"")+
        button("png",icon("export")+"PNG","Скачать линейный график PNG")+
        (config.exportUrl?button("html",icon("export")+"HTML","Скачать отчёт за выбранный период"):"")+
        (config.close?button("close",icon("close"),"Закрыть отчёт"):"")+'</div></header>';
      const subtitle='<div class="ar-heading ar-caption"><h3>'+ (p.week?"Недельный":"Ежедневный")+' отчёт <span>· '+p.title+'</span></h3><small>'+p.stats.count+' из '+p.hours+' ч '+(view.xp?"кэша ":"")+'с данными · МСК</small></div>';
      const tournaments=logPanel(p,view);
      const main=state.mode==="overview"?cards(p)+tournaments+rangeChart(p,state):tournaments+(state.mode==="table"?tableView(p,state):heatView(p,state));
      const snapshot=p.hasSnapshot?'<div class="ar-snapshot"><b>Снимок · '+P.date(view.scannedAt)+" в "+P.time(view.scannedAt)+' МСК</b>Кэш-столы '+fmt(view.now.tables)+' · Игроки '+fmt(view.now.players)+' · За столом '+fmt(view.now.avgTable)+'</div>':"";
      root.innerHTML='<div class="ar" data-mode="'+state.mode+'"><div class="ar-wrap">'+head+controls(p,state)+subtitle+
        (stale&&!config.demo?'<div class="ar-warning">'+(view.xp?"Нет свежего снимка кэш-столов.":"Нет свежего снимка. Показана сохранённая история.")+'</div>':"")+
        (!p.stats.count&&!view.xp?empty("В этом периоде нет снимков. Выберите другую дату."):"")+main+
        (state.mode==="overview"?"":rangeChart(p,state))+snapshot+split(p,view)+
        '<p class="ar-note">В каждом часе учтён последний снимок. Прочерк означает отсутствие данных. Входы в МТТ и занятые места не равны числу уникальных игроков. '+(p.stats.exact?"Пик рассчитан по одновременным снимкам.":"Максимум рассчитан по часовым значениям.")+'</p></div></div>';
      const input=root.querySelector("[data-field=source]");
      if (input) input.value=view.xp.source;
      const box=root.querySelector(".ar-plot");
      drawChart(box,p,state);
      observer=new ResizeObserver(()=>drawChart(box,p,state));
      observer.observe(box);
      if(top) {
        root.scrollTop=0;
        const active=root.querySelector(".ar-current");
        const table=root.querySelector(".ar-table-card .ar-scroll");
        if(table && active) table.scrollTop=active.getBoundingClientRect().top-table.getBoundingClientRect().top-table.clientHeight/2;
      }
      else {
        const scroller=root.querySelector(".ar-scroll");
        if(scroller)scroller.scrollTop=scroll;
        const matrix=root.querySelector(".ar-matrix");
        if(matrix)matrix.scrollLeft=left;
      }
      if(focus.act||focus.field)Array.from(root.querySelectorAll("[data-act],[data-field]")).find((e)=>
        focus.act ? e.dataset.act===focus.act : e.dataset.field===focus.field)?.focus({preventScroll:true});
    }
    function period(value) {
      if(state.range==="week")state.week=value==="rolling"?"rolling":Number(value);
      else state.day=Number(value);
      state.row=state.cell=null;
      paint(true);
    }
    root.onchange=(e)=>{
      if(e.target.dataset.field==="date")period(e.target.value);
      if(e.target.dataset.field==="zone"){state.tz2=Number(e.target.value);remember("bros-tz2",state.tz2);paint();}
    };
    root.onclick=async(e)=>{
      const tr=e.target.closest("[data-row]");
      const action=e.target.closest("[data-act]")?.dataset.act || (tr?"row:"+tr.dataset.row:"");
      if(!action)return;
      const [name,val]=action.split(":");
      switch(name){
        case "mode":state.mode=val;remember("bros-report-mode",val);break;
        case "prev":case "next":{
          const select=root.querySelector('[data-field="date"]');
          return period(select.options[select.selectedIndex+(name==="prev"?1:-1)].value);
        }
        case "range":
          if(val===state.range)return;
          if(val==="day" && !(state.day>=p.start&&state.day<p.end))state.day=Math.min(p.today,p.end-P.DAY);
          if(val==="week" && !(state.day>= (state.week==="rolling"?p.today-6*P.DAY:state.week) && state.day<(state.week==="rolling"?p.today+P.DAY:state.week+7*P.DAY)))state.week=P.monday(state.day);
          state.range=val;
          state.row=state.cell=null;
          break;
        case "day":state.range="day";return period(val);
        case "metric":state.metric=val;state.cell=null;break;
        case "series":
          if(state.on[val] && Object.values(state.on).filter(Boolean).length===1)return;
          state.on[val]=!state.on[val];break;
        case "sort":state.dir=state.sort===val?-state.dir:-1;state.sort=val;break;
        case "row":state.row=Number(val);break;
        case "cell":state.cell=Number(val);break;
        case "html":return download(config.exportUrl+"&start="+p.start+"&range="+state.range,"activity.html");
        case "png":try{await saveChart(root,config.title,p,state);}catch{alert("Не удалось сохранить график.");}return;
        case "source": {
          const msg=root.querySelector(".xp-source p");
          const source=root.querySelector("[data-field=source]").value;
          clearInterval(poll);
          msg.textContent="Проверяю путь…";
          try {
            const res=await fetch("/api/xpoker-source",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({source})});
            const data=await res.json();
            if(!data.ok)throw Error(data.error);
            if(msg.isConnected) return config.reload({...state});
          } catch(err) { msg.textContent=err.message; }
          return;
        }
        case "reload":return config.reload({...state});
        case "close":return config.close();
      }
      paint(["range","mode"].includes(name));
    };
    if(config.state)Object.assign(state,config.state);
    paint(true);
    return ()=>{clearInterval(poll);observer?.disconnect();root.onclick=null;root.onchange=null;};
  }
  return { mount };
})();
