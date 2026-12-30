import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import { buildHydraContextBlock, usesServerPrompt } from "./context-format.mjs";

const REST_FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const READ_MAX_LINE_CHARS = 2000;

async function trustedDirectory(folder) {
  const info = await fs.lstat(folder);
  return info.isDirectory() && await fs.realpath(folder) === folder &&
    (!process.getuid || (info.uid === process.getuid() && !(info.mode & 0o022)));
}

async function privateDirectory(folder) {
  if (!await trustedDirectory(path.dirname(folder))) return false;
  await fs.mkdir(folder, { mode: 0o700 }).catch((error) => {
    if (error.code !== "EEXIST") throw error;
  });
  return trustedDirectory(folder);
}

function forRead(text) {
  const lines = text.split("\n");
  if (lines.every((line) => line.length <= READ_MAX_LINE_CHARS)) return text;
  const output = [];
  for (const line of lines) {
    let start = 0;
    while (line.length - start > READ_MAX_LINE_CHARS) {
      const limit = start + READ_MAX_LINE_CHARS;
      const space = line.lastIndexOf(" ", limit - 1);
      let end = space >= start + READ_MAX_LINE_CHARS / 2 ? space + 1 : limit;
      if (/[\uD800-\uDBFF]/.test(line[end - 1])) end--;
      output.push(line.slice(start, end));
      start = end;
    }
    output.push(line.slice(start));
  }
  output.splice(1, 0, "note: Long lines in this file are wrapped for OpenCode Read.");
  return output.join("\n");
}

export async function recallBlock(recall, { hostLimit, dataDir }) {
  const inline = buildHydraContextBlock({ ...recall, hostLimit });
  const hasServerPrompt = usesServerPrompt(recall.memory, recall.query) || usesServerPrompt(recall.knowledge, recall.query);
  if (!hasServerPrompt && (!hostLimit || inline === buildHydraContextBlock(recall))) return inline;

  const whole = buildHydraContextBlock({ ...recall, maxContextChars: null, full: true });
  if (whole === inline) return inline;

  const root = path.resolve(dataDir);
  const folder = path.join(root, "recall");
  const restPath = path.join(folder, `hydradb-recall-${crypto.randomUUID()}.txt`);
  if (/[\r\n]/.test(restPath)) return inline;
  const withFile = buildHydraContextBlock({ ...recall, hostLimit, restPath });
  if (!withFile.includes(restPath)) return inline;
  try {
    if (!await privateDirectory(root) || !await privateDirectory(folder)) return inline;
    const ignore = path.join(folder, ".gitignore");
    await fs.writeFile(ignore, "*\n", { flag: "wx", mode: 0o600 }).catch(async (error) => {
      if (error.code !== "EEXIST" || !(await fs.lstat(ignore)).isFile() || await fs.readFile(ignore, "utf8") !== "*\n") throw error;
    });
    await fs.writeFile(restPath, forRead(whole), { flag: "wx", mode: 0o600 });
    const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !/^hydradb-recall-[0-9a-f-]{36}\.txt$/.test(entry.name)) continue;
      const file = path.join(folder, entry.name);
      const info = await fs.lstat(file).catch(() => null);
      if (info?.isFile() && Date.now() - info.mtimeMs > REST_FILE_TTL_MS) await fs.unlink(file).catch(() => {});
    }
    return withFile;
  } catch {
    return inline;
  }
}
