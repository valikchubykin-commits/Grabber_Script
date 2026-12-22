"use strict";

const https = require("https");

const ROOMS = [
  { app: "xpoker", name: "Xpoker", host: "xpoker.hammerfell-bs.com", logo: "/logos/xpoker.png" },
  { app: "pokerbros", name: "Bros", host: "pokerbros.hammerfell-bs.com", logo: "/logos/pokerbros.png" },
  { app: "clubgg", name: "ClubGG", host: "clubgg.hammerfell-bs.com", logo: "/logos/clubgg.png" },
  { app: "pokerman", name: "PokerMan", host: "pokerman.hammerfell-bs.com", logo: "/logos/pokerman.png" },
];

function roomByApp(app) {
  return ROOMS.find((room) => room.app === app) || null;
}

function authHeader(login, password) {
  return `Basic ${Buffer.from(`${login}:${password}`).toString("base64")}`;
}

function request(host, method, requestPath, { body, login, password, timeout } = {}) {
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const headers = { accept: "application/json" };
    if (login && password) headers.authorization = authHeader(login, password);
    if (payload) {
      headers["content-type"] = "application/json";
      headers["content-length"] = String(payload.length);
    }
    const req = https.request({
      hostname: host,
      path: requestPath,
      method,
      headers,
      timeout: timeout || 30000,
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        let json = null;
        if (raw) {
          try {
            json = JSON.parse(raw);
          } catch {
            json = null;
          }
        }
        resolve({ status: res.statusCode || 0, json });
      });
    });
    req.on("error", reject);
    req.on("timeout", () => req.destroy(new Error("timeout")));
    if (payload) req.write(payload);
    req.end();
  });
}

async function checkLogin(login, password) {
  const res = await request(ROOMS[2].host, "POST", "/api/auth", {
    body: { username: login, password },
    timeout: 20000,
  });
  if (res.status >= 200 && res.status < 300) return { ok: true };
  if (res.status === 401 || res.status === 403) return { ok: false, error: "Неверный логин или пароль HammerFell" };
  return { ok: false, error: `HammerFell ответил ${res.status || "ошибкой"}` };
}

function idOf(value) {
  if (value == null) return "";
  if (typeof value === "object") return String(value.id ?? value.value ?? value.label ?? "").trim();
  const id = String(value).trim();
  return id === "0" || id.toLowerCase() === "null" ? "" : id;
}

function kindOf(gameType) {
  return /MTT/i.test(String(gameType || "")) ? "mtt" : "cash";
}

const SUPER_BY_LEAGUE = {
  "4800": "3939",
  "7584": "3939",
};

function unionTitle(id) {
  if (!id) return "Без союза";
  if (id === "397") return "Jackpot";
  return `Союз ${id}`;
}

function superTitle(id) {
  return id ? `Суперсоюз ${id}` : "";
}

function superIdOf(league, apiSuper) {
  const fromApi = idOf(apiSuper);
  if (fromApi && fromApi !== "0") return fromApi;
  return SUPER_BY_LEAGUE[String(league || "")] || "";
}

function groupLobby(tables) {
  const unions = new Map();
  for (const table of tables || []) {
    const league = idOf(table.league);
    const superId = superIdOf(league, table.superLeague);
    const clubId = idOf(table.club);
    if (!clubId) continue;
    if (!unions.has(league)) {
      unions.set(league, {
        id: league,
        name: unionTitle(league),
        superId,
        superName: superTitle(superId),
        clubs: new Map(),
      });
    }
    const union = unions.get(league);
    if (!union.clubs.has(clubId)) {
      union.clubs.set(clubId, { id: clubId, name: `Клуб ${clubId}`, cash: [], mtt: [] });
    }
    const club = union.clubs.get(clubId);
    const kind = kindOf(table.gameType);
    const id = String(table.tableId || "").trim();
    if (!id || club[kind].some((item) => item.id === id)) continue;
    club[kind].push({
      id,
      name: String(table.tableName || id),
      kind,
      players: Number(table.playerCount) || 0,
      max: Number(table.maxPlayer) || 0,
    });
  }
  const list = [...unions.values()].map((union) => {
    const clubs = [...union.clubs.values()].sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
    for (const club of clubs) {
      club.cash.sort((a, b) => a.name.localeCompare(b.name));
      club.mtt.sort((a, b) => a.name.localeCompare(b.name));
    }
    return {
      id: union.id,
      name: union.name,
      superId: union.superId || "",
      superName: union.superName || "",
      clubs,
      cashCount: clubs.reduce((sum, club) => sum + club.cash.length, 0),
      mttCount: clubs.reduce((sum, club) => sum + club.mtt.length, 0),
    };
  });
  list.sort((a, b) => a.name.localeCompare(b.name, "ru"));
  return { unions: list };
}

async function fetchTables(login, password, app) {
  const room = roomByApp(app);
  if (!room) return { ok: false, error: "Такой румы нет", tables: [] };
  const tables = [];
  for (let page = 0; page < 20; page += 1) {
    let res;
    try {
      res = await request(room.host, "GET", `/api/lobby-tables?page=${page}&size=300`, {
        login,
        password,
        timeout: 45000,
      });
    } catch {
      return { ok: false, error: "HammerFell не ответил. Вход сохранён.", tables: [] };
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, error: "Вход HammerFell не принят. Войди ещё раз.", tables: [] };
    }
    if (res.status < 200 || res.status >= 300 || !res.json) {
      return { ok: false, error: `HammerFell ответил ${res.status || "ошибкой"}`, tables: [] };
    }
    const content = res.json.content;
    if (!Array.isArray(content) || content.some((table) => !table || typeof table !== "object")) {
      return { ok: false, error: "Неверный формат лобби.", tables: [] };
    }
    tables.push(...content);
    if (res.json.last || (!content.length && res.json.last !== false)) break;
    if (!content.length || page === 19) return { ok: false, error: "Получены не все страницы лобби.", tables: [] };
  }
  return { ok: true, app, room: room.name, tables };
}

async function lobbyForRoom(login, password, app) {
  const loaded = await fetchTables(login, password, app);
  if (!loaded.ok) return { ok: false, error: loaded.error, unions: [] };
  return { ok: true, app, room: loaded.room, tables: loaded.tables, ...groupLobby(loaded.tables) };
}

async function fetchActiveTables(login, password, app) {
  const room = roomByApp(app);
  if (!room) return { ok: false, error: "Такой румы нет", tables: [] };
  let res;
  try {
    res = await request(room.host, "GET", "/api/tables/active?newTablesFirst=true", {
      login,
      password,
      timeout: 15000,
    });
  } catch {
    return { ok: false, error: "HammerFell не ответил.", tables: [] };
  }
  if (res.status === 401 || res.status === 403) {
    return { ok: false, error: "Вход HammerFell не принят.", tables: [] };
  }
  if (res.status < 200 || res.status >= 300 || !Array.isArray(res.json)) {
    return { ok: false, error: `HammerFell ответил ${res.status || "ошибкой"}`, tables: [] };
  }
  return { ok: true, app, room: room.name, tables: res.json };
}

module.exports = { ROOMS, roomByApp, checkLogin, fetchTables, fetchActiveTables, lobbyForRoom, groupLobby, superIdOf, superTitle, unionTitle };
