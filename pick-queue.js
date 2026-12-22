"use strict";

// Serialize full replacements of one room's picks. While a request is in
// flight only the latest pending snapshot needs to be sent.
function createPickQueue(send, status, delay = 250) {
  let pending = null;
  let running = null;
  let timer;
  async function drain() {
    let warning = "";
    while (pending !== null) {
      const body = pending;
      pending = null;
      try {
        const result = await send(body);
        if (!result.ok) throw new Error(result.error || "Ошибка сохранения");
        warning = result.warning || "";
      } catch (err) {
        if (pending !== null) continue;
        pending = body;
        status("error", "Не сохранилось. " + err.message);
        return false;
      }
    }
    status("saved", warning || "Сохранено");
    return true;
  }
  function flush() {
    clearTimeout(timer);
    if (running) return running;
    if (pending === null) return Promise.resolve(true);
    running = drain().finally(() => { running = null; });
    return running;
  }
  function schedule(value) {
    pending = JSON.stringify(value);
    status("saving", "Сохраняю…");
    clearTimeout(timer);
    if (!running) timer = setTimeout(flush, delay);
  }
  return { schedule, flush, dirty: () => pending !== null || running !== null };
}

if (typeof module !== "undefined") module.exports = { createPickQueue };
