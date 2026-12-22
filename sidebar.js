"use strict";

// The same navigation is mounted on the overview and the club picker.
const Sidebar = (() => {
  const read = (key) => { try { return localStorage.getItem("bros-side-" + key); } catch { return null; } };
  const write = (key, value) => { try { localStorage.setItem("bros-side-" + key, value); } catch {} };
  const root = document.documentElement;
  const narrow = matchMedia("(max-width: 760px)");
  let compact = read("compact") === "1";
  let folded = read("folded") === "1";
  root.classList.toggle("side-mini", compact || narrow.matches);

  const paths = {
    panel: "M5 4h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM10 4v16m6-11-3 3 3 3",
    overview: "M3 3h7v9H3zM14 3h7v5h-7zM3 16h7v5H3zM14 12h7v9h-7z",
    sheets: "M5 3h14q2 0 2 2v14q0 2-2 2H5q-2 0-2-2V5q0-2 2-2ZM3 9h18M3 15h18M10 9v12",
    chart: "M3 3v17h18M7 15l4-5 4 2 6-8",
    log: "M6 4h12a2 2 0 0 1 2 2v14H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 8h8M8 12h8M8 16h4",
    settings: "M3 7h3m6 0h9M3 17h9m6 0h3M6 7a3 3 0 1 0 6 0a3 3 0 1 0-6 0M12 17a3 3 0 1 0 6 0a3 3 0 1 0-6 0",
    account: "M8 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0M4 21v-2a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v2",
    down: "M6 9l6 6 6-6",
    close: "M6 6l12 12M6 18 18 6",
  };
  function icon(name) {
    return '<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="' + paths[name] + '"/></svg>';
  }
  function node(tag, cls, text) {
    const el = document.createElement(tag);
    el.className = cls;
    if (text != null) el.textContent = text;
    return el;
  }
  function label(button, text) {
    button.setAttribute("aria-label", text);
    button.title = text;
  }
  function button(name, text, action) {
    const el = node("button", "side-item");
    el.type = "button";
    if (name) el.innerHTML = icon(name);
    el.append(node("span", "side-label", text));
    label(el, text);
    el.addEventListener("click", action);
    return el;
  }

  let options, rooms, current, sheetKey = "", entries = [], signature;
  let selectedRoom, roomCount, dragging, synced = false;
  const roomButtons = new Map();
  const nav = node("nav", "side-links");
  const roomList = node("div", "side-rooms");
  const sheetList = node("div", "side-sheets");
  const sheetCount = node("span", "side-count");
  const status = node("div", "side-status");
  const dialog = node("dialog", "side-dialog");
  const content = node("div", "side-dialog-body");
  const veil = node("div", "side-veil");
  const toggle = button("panel", "", () => {
    const mini = !root.classList.contains("side-mini");
    if (!narrow.matches) {
      compact = mini;
      write("compact", mini ? "1" : "0");
    }
    layout(mini);
  });
  const fold = button("down", "", () => {
    folded = !folded;
    write("folded", folded ? "1" : "0");
    layout(root.classList.contains("side-mini"));
  });
  const overview = button("overview", "Обзор и алерты", () => go("overview"));
  const tables = button("sheets", "Таблицы", () => go("tables"));
  const activity = button("chart", "История активности", () => go("activity"));
  const account = button("account", "Аккаунт", () => {
    show("Аккаунт");
    content.append(node("p", "", synced ? "Используется сохранённый вход HammerFell." : "Вход в HammerFell не выполнен."));
    if (synced) {
      content.append(node("p", "meta", "«Другой доступ» сбросит текущий вход на этом компьютере."));
      content.append(button("", "Другой доступ", () => go("logout")));
    } else content.append(button("", "Войти", () => go("overview")));
  });

  function layout(mini) {
    root.classList.toggle("side-mini", mini);
    root.classList.toggle("side-overlay", !mini && narrow.matches);
    document.querySelector(".sd-main").inert = !mini && narrow.matches;
    label(toggle, (mini ? "Развернуть" : "Свернуть") + " панель · Ctrl+B");
    toggle.setAttribute("aria-expanded", String(!mini));
    fold.setAttribute("aria-expanded", String(!folded));
    label(fold, folded ? "Показать таблицы" : "Свернуть таблицы");
    sheetList.hidden = mini || folded;
    highlight();
  }
  function closeOverlay() {
    if (root.classList.contains("side-overlay")) layout(true);
  }
  function highlight() {
    for (const item of nav.querySelectorAll("[aria-current]")) item.removeAttribute("aria-current");
    let active = overview;
    if (current === "room") active = roomButtons.get(options.app);
    if (current === "tables") {
      active = !sheetList.hidden && sheetKey && entries.find((item) => item.id === sheetKey)?.button || tables;
    }
    if (active) active.setAttribute("aria-current", "page");
  }
  function screen(name, id) {
    current = name;
    sheetKey = id || "";
    highlight();
  }
  function show(title) {
    closeOverlay();
    dialog.querySelector("h2").textContent = title;
    content.replaceChildren();
    if (!dialog.open) dialog.showModal();
  }
  async function log() {
    show("Журнал событий таблиц");
    const box = node("pre", "side-log", "Загрузка…");
    content.append(box);
    try {
      const data = await (await fetch("/api/landing")).json();
      box.textContent = (data.log || []).slice().reverse().join("\n") || data.error || "Событий пока нет.";
    } catch {
      box.textContent = "Не удалось загрузить журнал.";
    }
  }
  async function go(target, id) {
    closeOverlay();
    if (dialog.open) dialog.close();
    if (options.flush && !await options.flush()) return;
    try {
      if (target === "logout") {
        const res = await fetch("/api/logout", { method: "POST" });
        if (!res.ok) throw new Error("Не удалось сбросить вход.");
        target = "overview";
        try { sessionStorage.removeItem("bros-sheet"); sessionStorage.setItem("bros-pane", "parser"); } catch {}
        location.href = "/";
        return;
      }
      if (target === "room" || target === "activity") {
        const room = rooms.find((r) => r.app === (id || options.app || selectedRoom)) || rooms[0];
        if (options.app === room.app) {
          if (target === "activity") document.getElementById("report").click();
          return;
        }
        const res = await fetch("/api/room", {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ room: room.app }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "Не удалось выбрать руму.");
        if (data.connected === false) return go("overview");
        const query = new URLSearchParams({ app: room.app, name: room.name });
        if (target === "activity") query.set("activity", "1");
        location.href = "/clubs?" + query.toString();
        return;
      }
      if (options.showPane) return options.showPane(target, id || "");
      const query = new URLSearchParams({ pane: target });
      try { sessionStorage.setItem("bros-sheet", id || ""); } catch {}
      location.href = "/?" + query.toString();
    } catch (err) {
      show("Не удалось перейти");
      content.append(node("p", "", err.message));
    }
  }

  function setOrder(from, to) {
    const index = rooms.findIndex((r) => r.app === from);
    if (index < 0 || to < 0 || to >= rooms.length || index === to) return;
    rooms.splice(to, 0, rooms.splice(index, 1)[0]);
    write("order", rooms.map((r) => r.app).join(","));
    orderRooms();
  }
  function orderRooms() {
    rooms.forEach((room, i) => {
      const el = roomButtons.get(room.app);
      el.setAttribute("aria-keyshortcuts", "Alt+" + (i + 1));
      roomList.append(el);
    });
    paintRooms();
  }
  function settings() {
    show("Настройки панели");
    content.append(node("p", "meta", "Ctrl+B сворачивает панель. Alt+1…4 открывает руму по порядку в списке."));
    content.append(node("strong", "", "Порядок рум"));
    const list = node("div", "side-sort");
    content.append(list);
    function paint() {
      list.replaceChildren();
      rooms.forEach((room, index) => {
        const row = node("div", "side-sort-row");
        row.append(node("span", "", (index + 1) + ". " + room.name));
        for (const step of [-1, 1]) {
          const move = button("", step === -1 ? "↑" : "↓", () => {
            setOrder(room.app, index + step);
            paint();
            const controls = list.children[index + step].querySelectorAll("button");
            const next = controls[step === -1 ? 0 : 1];
            (next.disabled ? controls[step === -1 ? 1 : 0] : next).focus();
          });
          label(move, room.name + (step === -1 ? " выше" : " ниже"));
          move.disabled = !rooms[index + step];
          row.append(move);
        }
        list.append(row);
      });
    }
    paint();
    content.append(node("p", "meta", "Румы можно перетаскивать прямо в панели. Число справа показывает, сколько клубов выбрано."));
  }

  function makeRoom(room) {
    const el = button("", room.name, () => go("room", room.app));
    const img = node("img", "side-logo");
    img.alt = "";
    img.src = room.logo;
    img.draggable = false;
    el.prepend(img);
    el.append(node("span", "side-count"));
    el.dataset.room = room.app;
    el.draggable = true;
    el.addEventListener("dragstart", (e) => {
      dragging = room.app;
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", room.app);
    });
    el.addEventListener("dragover", (e) => {
      if (dragging) { e.preventDefault(); el.classList.add("side-drop"); }
    });
    el.addEventListener("dragleave", () => el.classList.remove("side-drop"));
    el.addEventListener("drop", (e) => {
      if (!dragging) return;
      e.preventDefault();
      setOrder(dragging, rooms.indexOf(room));
    });
    el.addEventListener("dragend", () => {
      dragging = null;
      for (const item of roomButtons.values()) item.classList.remove("side-drop");
    });
    roomButtons.set(room.app, el);
  }
  function paintRooms() {
    rooms.forEach((room, i) => {
      const el = roomButtons.get(room.app);
      const count = room.app === options.app && roomCount != null ? roomCount : room.count;
      const age = room.scannedAt ? Math.max(0, Math.floor((Date.now() - room.scannedAt) / 60000)) : null;
      const stale = room.stale || age >= 15;
      const warning = age == null ? "Нет ответа" : "Данные устарели, " + age + " мин назад";
      const busy = room.busy || (room.app === options.app && loadingRoom);
      const badge = el.querySelector(".side-count");
      badge.textContent = busy ? "" : stale ? (age == null ? "!" : age + " мин") : count ?? "—";
      el.classList.toggle("side-stale", Boolean(stale));
      el.classList.toggle("side-busy", Boolean(busy));
      const detail = busy ? "Обновляется" : stale ? warning : "Выбрано клубов: " + (count ?? "—");
      label(el, room.name + " · " + detail + " · Alt+" + (i + 1));
    });
    const selected = rooms.find((room) => room.app === (options.app || selectedRoom));
    label(activity, "История активности" + (selected ? " · " + selected.name : ""));
  }
  function sheets(list) {
    const normalized = list.map(({ id, tab, on, dryRun, error }) => ({
      id, tab, state: !on ? "off" : error ? "error" : dryRun ? "dry" : "on",
    }));
    const next = JSON.stringify(normalized);
    if (signature === next) return;
    signature = next;
    sheetList.replaceChildren();
    sheetCount.textContent = String(list.length);
    fold.hidden = !list.length;
    const states = { off: "Отключена", error: "Ошибка подключения", dry: "Без записи", on: "Включена" };
    entries = normalized.map(({ id, tab, state }) => {
      const el = button("", tab || "Вкладка", () => go("tables", id));
      el.prepend(node("i", "sd-dot " + state));
      label(el, (tab || "Вкладка") + " · " + states[state]);
      sheetList.append(el);
      return { id, button: el };
    });
    highlight();
  }
  let checking = false, pending = false, loadingRoom = false;
  function loading(value) {
    loadingRoom = value;
    paintRooms();
    if (!value) refresh();
  }
  async function refresh() {
    if (checking) { pending = true; return; }
    checking = true;
    try {
      const res = await fetch("/api/sidebar", { signal: AbortSignal.timeout(6000) });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error();
      selectedRoom = data.selected;
      synced = data.connected;
      for (const room of rooms) Object.assign(room, data.rooms[room.app]);
      sheets(data.sheets);
      statusText("Сервер работает", "on");
    } catch {
      statusText("Нет связи", "error");
      for (const room of rooms) { room.stale = true; room.busy = false; }
    } finally {
      checking = false;
      paintRooms();
      if (pending) { pending = false; refresh(); }
    }
  }
  function statusText(text, color) {
    status.title = text;
    status.replaceChildren(node("i", "sd-dot " + color), node("span", "side-label", text));
  }
  function mount(config) {
    options = config;
    const order = (read("order") || "").split(",");
    const rank = (room) => order.includes(room.app) ? order.indexOf(room.app) : 100;
    rooms = config.rooms.map((room) => ({ ...room })).sort((a, b) => rank(a) - rank(b));
    current = config.app ? "room" : "overview";
    const side = document.querySelector(".sd-side");
    const head = node("div", "side-head");
    head.append(node("b", "side-label", "table parser"), toggle);
    nav.setAttribute("aria-label", "Навигация");
    const tableRow = node("div", "side-table-row");
    tables.append(sheetCount);
    fold.hidden = true;
    tableRow.append(tables, fold);
    toggle.setAttribute("aria-keyshortcuts", "Control+b");
    rooms.forEach(makeRoom);
    orderRooms();
    nav.append(overview, node("div", "side-rule"), node("div", "side-heading", "Клубы по румам"), roomList,
      node("div", "side-rule"), tableRow, sheetList, node("div", "side-rule"), activity, button("log", "Журнал событий", log));
    const foot = node("div", "side-foot");
    statusText("Проверка связи", "off");
    foot.append(button("settings", "Настройки", settings), account, status);
    side.append(head, nav, foot);
    const title = node("h2", "");
    title.id = "side-dialog-title";
    dialog.setAttribute("aria-labelledby", title.id);
    const close = button("close", "", () => dialog.close());
    label(close, "Закрыть");
    const bar = node("div", "side-head");
    bar.append(title, close);
    dialog.append(bar, content);
    document.body.append(veil, dialog);
    veil.addEventListener("click", closeOverlay);
    layout(compact || narrow.matches);
    narrow.addEventListener("change", () => layout(compact || narrow.matches));
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeOverlay();
      if (event.repeat || event.shiftKey || event.metaKey || dialog.open ||
          event.target.closest("input,textarea,select,[contenteditable=true]") ||
          document.querySelector(".act-drawer:not([hidden]),.sd-modal:not([hidden])")) return;
      if (event.ctrlKey && !event.altKey && event.code === "KeyB") {
        event.preventDefault();
        toggle.click();
      } else if (event.altKey && !event.ctrlKey && /^Digit[1-4]$/.test(event.code)) {
        event.preventDefault();
        roomButtons.get(rooms[Number(event.code.slice(-1)) - 1].app).click();
      }
    });
    refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, 20000);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  }
  return { mount, screen, sheets, refresh, loading, go, setCount(value) { roomCount = value; paintRooms(); } };
})();
