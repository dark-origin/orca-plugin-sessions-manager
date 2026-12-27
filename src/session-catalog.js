import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isMeaningfulUserText } from "./status.js";

const logDecoder = new TextDecoder("utf8");
const sessionCursors = new Map();
const codexTitleCache = {};
const codexTitleCursor = createSessionCursor();

async function readCodexTitles() {
  const indexPath = path.join(os.homedir(), ".codex", "session_index.jsonl");
  if (!fs.existsSync(indexPath)) return {};
  const stat = fs.statSync(indexPath);
  try {
    await readSessionLogUpdates(indexPath, codexTitleCursor, stat,
      () => { for (const key of Object.keys(codexTitleCache)) delete codexTitleCache[key]; },
      line => {
        let event;
        try { event = JSON.parse(line); } catch (error) { return; }
        if (event.id && typeof event.thread_name === "string" && event.thread_name.trim()) {
          codexTitleCache[event.id] = event.thread_name.trim();
        }
      });
  } catch (error) {}
  return codexTitleCache;
}

function createSessionCursor() {
  return {
    initialized: false,
    size: 0,
    mtimeMs: 0,
    pending: null,
    header: null,
    meta: null,
    currentCwd: null,
    firstUser: null,
    lastMessage: null,
    lastUser: null,
    messageCount: 0,
    lastTs: null,
    sessionName: null
  };
}

async function readSessionLogUpdates(filePath, cursor, stat, resetCursor, onLine) {
  const changed = !cursor.initialized || stat.size !== cursor.size || stat.mtimeMs !== cursor.mtimeMs;
  if (!changed) return;
  const reset = !cursor.initialized || stat.size < cursor.size ||
    (stat.size === cursor.size && stat.mtimeMs !== cursor.mtimeMs);
  if (reset) {
    cursor.size = 0;
    cursor.pending = null;
    resetCursor(cursor);
  }
  cursor.initialized = true;
  const length = stat.size - cursor.size;
  if (length <= 0) {
    cursor.size = stat.size;
    cursor.mtimeMs = stat.mtimeMs;
    return;
  }
  const handle = await fs.promises.open(filePath, "r");
  try {
    const bytes = Buffer.allocUnsafe(length);
    const read = await handle.read(bytes, 0, length, cursor.size);
    const chunk = bytes.subarray(0, read.bytesRead);
    const combined = cursor.pending ? Buffer.concat([cursor.pending, chunk]) : chunk;
    const boundary = combined.lastIndexOf(0x0a);
    if (boundary >= 0) {
      cursor.pending = Buffer.from(combined.subarray(boundary + 1));
      const complete = logDecoder.decode(combined.subarray(0, boundary + 1));
      for (const line of complete.split(/\r?\n/)) {
        if (line) onLine(line);
      }
    } else {
      cursor.pending = Buffer.from(combined);
    }
    cursor.size = stat.size;
    cursor.mtimeMs = stat.mtimeMs;
  } finally {
    await handle.close();
  }
}

function resetRpiCursor(cursor) {
  cursor.header = null;
  cursor.firstUser = null;
  cursor.lastMessage = null;
  cursor.lastUser = null;
  cursor.messageCount = 0;
  cursor.lastTs = null;
  cursor.sessionName = null;
}

function processRpiLine(cursor, line) {
  let event;
  try { event = JSON.parse(line); } catch (error) { return; }
  if (!cursor.header && event.kind === "header") {
    cursor.header = event;
    return;
  }
  if (event.kind === "fact" && event.fact === "name") {
    cursor.sessionName = typeof event.name === "string" ? event.name.trim() : null;
    return;
  }
  if (event.kind !== "entry" || !event.message?.role) return;
  cursor.messageCount++;
  const content = typeof event.message.content === "string" ? event.message.content : "";
  if (event.message.role === "user" && !cursor.firstUser && content.length > 2 &&
    !content.startsWith("Windows PowerShell") && isMeaningfulUserText(content)) {
    cursor.firstUser = content.slice(0, 500);
  }
  if (event.message.role === "user" && content.length > 2 && isMeaningfulUserText(content)) {
    cursor.lastUser = content.slice(0, 300);
  }
  if (event.message.role === "assistant" && content.length > 0) {
    cursor.lastMessage = content.slice(0, 300);
  }
  if (event.timestamp) cursor.lastTs = event.timestamp;
}

function rpiSessionFromCursor(cursor, stat) {
  const header = cursor.header;
  if (!header || header.kind !== "header") return null;
  if (header.parentSessionId || header.legacyParentSessionPath) return null;
  const lastTs = Number(cursor.lastTs) || Number(header.createdAt) || stat.mtimeMs;
  return {
    id: header.id,
    agent: "rpi",
    title: cursor.sessionName || cursor.firstUser || ("Session " + header.id.slice(0, 8)),
    cwd: header.cwd || null,
    workspaceId: null,
    createdAt: header.createdAt,
    updatedAt: lastTs,
    messageCount: cursor.messageCount,
    running: false,
    source: "rpi",
    firstMessage: cursor.firstUser,
    lastMessage: cursor.lastMessage,
    lastUserMessage: cursor.lastUser
  };
}

function resetCodexCursor(cursor) {
  cursor.meta = null;
  cursor.currentCwd = null;
  cursor.firstUser = null;
  cursor.lastMessage = null;
  cursor.lastUser = null;
  cursor.messageCount = 0;
  cursor.lastTs = null;
}

function processCodexLine(cursor, line) {
  let event;
  try { event = JSON.parse(line); } catch (error) { return; }
  if (event.type === "session_meta") {
    cursor.meta = event.payload;
    return;
  }
  if (event.type === "turn_context" && event.payload?.cwd) {
    cursor.currentCwd = event.payload.cwd;
    return;
  }
  if (event.type !== "response_item" || !event.payload?.role) return;
  const item = event.payload;
  const texts = Array.isArray(item.content) ? item.content : [];
  const text = texts
    .filter(item => item.type === "input_text" || item.type === "output_text")
    .map(item => item.text)
    .join(" ");
  cursor.messageCount++;
  if (item.role === "user" && !cursor.firstUser && text.length > 2 && isMeaningfulUserText(text)) {
    cursor.firstUser = text.slice(0, 500);
  }
  if (item.role === "user" && text.length > 2 && isMeaningfulUserText(text)) {
    cursor.lastUser = text.slice(0, 300);
  }
  if (item.role === "assistant" && text.length > 0) {
    cursor.lastMessage = text.slice(0, 300);
  }
  if (event.timestamp) cursor.lastTs = new Date(event.timestamp).getTime();
}

function codexSessionFromCursor(cursor, stat) {
  const payload = cursor.meta;
  if (!payload?.id) return null;
  if (payload.source && payload.source.subagent) return null;
  return {
    id: payload.id,
    agent: "codex",
    title: codexTitleCache[payload.id] || cursor.firstUser || ("Codex " + payload.id.slice(0, 8)),
    cwd: cursor.currentCwd || payload.cwd || null,
    workspaceId: null,
    createdAt: payload.timestamp ? new Date(payload.timestamp).getTime() : stat.mtimeMs,
    updatedAt: Number(cursor.lastTs) || stat.mtimeMs,
    messageCount: cursor.messageCount,
    running: false,
    source: "codex",
    firstMessage: cursor.firstUser,
    lastMessage: cursor.lastMessage,
    lastUserMessage: cursor.lastUser
  };
}

export async function scanRpiSessions(limit, cutoff) {
  const sessionsDir = path.join(os.homedir(), ".rpi", "sessions");
  if (!fs.existsSync(sessionsDir)) return [];
  const latest = new Map();
  const candidates = [];
  for (const dir of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(sessionsDir, dir.name);
    let files;
    try {
      files = fs.readdirSync(dirPath).filter(file =>
        file.endsWith(".jsonl") && !file.includes(".lock") && !file.includes(".progress")
      );
    } catch (error) { continue; }
    for (const file of files) {
      const filePath = path.join(dirPath, file);
      try {
        candidates.push({ filePath, stat: fs.statSync(filePath) });
      } catch (error) {}
    }
  }
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const maxScan = Math.min(candidates.length, Math.max(limit * 3, limit + 20));
  let scanned = 0;
  for (const candidate of candidates) {
    if (latest.size >= limit || scanned >= maxScan) break;
    if (cutoff && candidate.stat.mtimeMs < cutoff) break;
    scanned++;
    try {
      let cursor = sessionCursors.get(candidate.filePath);
      if (!cursor) {
        cursor = createSessionCursor();
        sessionCursors.set(candidate.filePath, cursor);
      }
      await readSessionLogUpdates(candidate.filePath, cursor, candidate.stat, resetRpiCursor, line => {
        processRpiLine(cursor, line);
      });
      const session = rpiSessionFromCursor(cursor, candidate.stat);
      if (session && (!cutoff || session.updatedAt >= cutoff)) latest.set(session.id, session);
    } catch (error) {}
  }
  return [...latest.values()].filter(session => Boolean(session.firstMessage));
}

export async function scanCodexSessions(limit, cutoff) {
  const sessionsDir = path.join(os.homedir(), ".codex", "sessions");
  if (!fs.existsSync(sessionsDir)) return [];
  const codexTitles = await readCodexTitles();
  const latest = new Map();
  const candidates = [];

  async function walk(dir, depth) {
    if (depth > 5) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (error) { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.name.endsWith(".jsonl") && !entry.name.includes(".lock") && !entry.name.includes(".progress")) {
        try {
          candidates.push({ fullPath, stat: fs.statSync(fullPath) });
        } catch (error) {}
      }
    }
  }

  await walk(sessionsDir, 0);
  candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  const maxScan = Math.min(candidates.length, Math.max(limit * 3, limit + 20));
  let scanned = 0;
  for (const candidate of candidates) {
    if (latest.size >= limit || scanned >= maxScan) break;
    if (cutoff && candidate.stat.mtimeMs < cutoff) break;
    scanned++;
    try {
      let cursor = sessionCursors.get(candidate.fullPath);
      if (!cursor) {
        cursor = createSessionCursor();
        sessionCursors.set(candidate.fullPath, cursor);
      }
      await readSessionLogUpdates(candidate.fullPath, cursor, candidate.stat, resetCodexCursor, line => {
        processCodexLine(cursor, line);
      });
      const session = codexSessionFromCursor(cursor, candidate.stat);
      if (session) {
        session.title = codexTitles[session.id] || session.title;
        if (!cutoff || session.updatedAt >= cutoff) latest.set(session.id, session);
      }
    } catch (error) {}
  }
  return [...latest.values()].filter(session => Boolean(session.firstMessage)).slice(0, limit);
}

export function findRpiSessionFile(sessionId) {
  const sessionsDir = path.join(os.homedir(), ".rpi", "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  for (const dir of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(sessionsDir, dir.name);
    try {
      const files = fs.readdirSync(dirPath).filter(file =>
        file.endsWith(".jsonl") && !file.includes(".lock") && !file.includes(".progress") && file.includes(sessionId)
      );
      let latest = null;
      let latestMtime = -1;
      for (const file of files) {
        const filePath = path.join(dirPath, file);
        const mtime = fs.statSync(filePath).mtimeMs;
        if (mtime > latestMtime) {
          latest = filePath;
          latestMtime = mtime;
        }
      }
      if (latest) return latest;
    } catch (error) {}
  }
  return null;
}
