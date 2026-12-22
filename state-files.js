"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

function readObject(file, initial) {
  let text;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return initial;
    throw err;
  }
  try {
    const value = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* Never overwrite unreadable state with defaults. */ }
  throw new Error("Повреждён файл " + path.basename(file) + ". Восстановите его из копии.");
}

function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(temp, text, { flag: "wx", flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

module.exports = { readObject, writeAtomic };
