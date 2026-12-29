import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { isMeaningfulUserText } from "./status.js";

const logDecoder = new TextDecoder("utf8");
const sessionCursors = new Map();
const codexTitleCache = {};
const codexTitleCursor = createSessionCursor();
const MAX_READ_BYTES = 4 * 1024 * 1024;
const MAX_MESSAGE_LENGTH = 4000;
const MAX_INLINE_IMAGE_LENGTH = 8 * 1024 * 1024;

function normalizeContentText(value) {
  return String(value || "").replace(/\r\n?/g, "\n").trim();
}

function cleanMessageText(value) {
  return normalizeContentText(String(value || "")
    .replace(/<image\b[^>]*>\s*/gi, "")
    .replace(/\s*<\/image>/gi, ""));
}

function extractMessageText(content) {
  if (typeof content === "string") return normalizeContentText(content);
  if (!Array.isArray(content)) return "";
  return normalizeContentText(content
    .filter(item => item && (item.type === "text" ||
      item.type === "input_text" || item.type === "output_text"))
    .map(item => item.text)
    .filter(text => typeof text === "string")
    .join("\n"));
}

function extractImageSources(content, text) {
  const urls = [];
  const paths = [];
  const dataUrls = [];
  const add = value => {
    if (typeof value !== "string" || !value) return;
    const source = value.trim();
    if (/^https?:\/\//i.test(source)) {
      if (!urls.includes(source)) urls.push(source);
      return;
    }
    if (/^data:image\//i.test(source)) {
      if (!dataUrls.includes(source)) dataUrls.push(source);
      return;
    }
    if (/^[a-zA-Z]:[\\/]|^\//.test(source) && !paths.includes(source)) paths.push(source);
  };
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item?.type === "input_image") add(item.image_url);
      if (item?.type === "image") add(item.image_url || item.url);
      if (item?.type === "image" && typeof item.data === "string") {
        add(item.mimeType
          ? "data:" + item.mimeType + ";base64," + item.data
          : "data:image/png;base64," + item.data);
      }
    }
  }
  const markdownPattern = /!\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  let match;
  while ((match = markdownPattern.exec(String(text || ""))) !== null) add(match[1]);
  const pathPattern = /<image\b[^>]*\bpath="([^"]+)"/gi;
  while ((match = pathPattern.exec(String(text || ""))) !== null) add(match[1]);
  return { urls, paths, dataUrls };
}

function applyMessageImages(cursor, role, images) {
  const lastDataUrl = images.dataUrls[images.dataUrls.length - 1] || null;
  const inlineDataUrl = lastDataUrl && lastDataUrl.length <= MAX_INLINE_IMAGE_LENGTH
    ? lastDataUrl
    : null;
  const hasImages = images.urls.length > 0 ||
    images.paths.length > 0 ||
    images.dataUrls.length > 0;
  if (role === "user" && hasImages) {
    cursor.lastUserImageUrls = images.urls.slice(-8);
    cursor.lastUserImagePaths = images.paths.slice(-8);
    cursor.lastUserImageDataUrl = inlineDataUrl;
    cursor.hasUserImage = true;
  }
  const hasUserImage = Boolean(cursor.lastUserImageUrls.length ||
    cursor.lastUserImagePaths.length || cursor.lastUserImageDataUrl ||
    cursor.hasUserImage);
  if (role === "assistant" && hasUserImage) return;
  if (images.urls.length) {
    cursor.imageUrls = [...new Set([...cursor.imageUrls, ...images.urls])].slice(-8);
  }
  if (images.paths.length) {
    cursor.imagePaths = [...new Set([...cursor.imagePaths, ...images.paths])].slice(-8);
  }
  if (inlineDataUrl) cursor.imageDataUrl = inlineDataUrl;
}

async function readCodexTitles() {
  const indexPath = path.join(os.homedir(), ".codex", "session_index.jsonl");
  if (!fs.existsSync(indexPath)) return {};
  const stat = fs.statSync(indexPath);
  try {
    await readSessionLogUpdates(indexPath, codexTitleCursor, stat,
      () => { for (const key of Object.keys(codexTitleCache)) delete codexTitleCache[key]; },
      line => {
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (!event || typeof event !== "object") return;
        if (event.id && typeof event.thread_name === "string" && event.thread_name.trim()) {
          codexTitleCache[event.id] = event.thread_name.trim();
        }
      });
  } catch {}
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
    lastAssistantMessage: null,
    lastUser: null,
    lastUserFull: null,
    messageCount: 0,
    replyCount: 0,
    lastReplyAt: null,
    lastTs: null,
    lastUserTs: null,
    lastAssistantTs: null,
    sessionName: null,
    imageUrls: [],
    imagePaths: [],
    imageDataUrl: null,
    hasUserImage: false,
    lastUserImageUrls: [],
    lastUserImagePaths: [],
    lastUserImageDataUrl: null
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
  const length = Math.min(stat.size - cursor.size, MAX_READ_BYTES);
  if (length <= 0) {
    cursor.size = stat.size;
    cursor.mtimeMs = stat.mtimeMs;
    return;
  }
  const handle = await fs.promises.open(filePath, "r");
  try {
    const bytes = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const read = await handle.read(bytes, offset, length - offset, cursor.size + offset);
      if (!read.bytesRead) break;
      offset += read.bytesRead;
    }
    const chunk = bytes.subarray(0, offset);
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
    cursor.size += offset;
    cursor.mtimeMs = stat.mtimeMs;
  } finally {
    await handle.close();
  }
}

function resetRpiCursor(cursor) {
  cursor.header = null;
  cursor.firstUser = null;
  cursor.lastMessage = null;
  cursor.lastAssistantMessage = null;
  cursor.lastUser = null;
  cursor.lastUserFull = null;
  cursor.messageCount = 0;
  cursor.replyCount = 0;
  cursor.lastReplyAt = null;
  cursor.lastTs = null;
  cursor.lastUserTs = null;
  cursor.lastAssistantTs = null;
  cursor.sessionName = null;
  cursor.imageUrls = [];
  cursor.imagePaths = [];
  cursor.imageDataUrl = null;
  cursor.hasUserImage = false;
  cursor.lastUserImageUrls = [];
  cursor.lastUserImagePaths = [];
  cursor.lastUserImageDataUrl = null;
}

function eventTimestamp(value) {
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : null;
}

function processRpiLine(cursor, line) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!event || typeof event !== "object") return;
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
  const rawText = extractMessageText(event.message.content);
  const images = extractImageSources(event.message.content, rawText);
  const content = cleanMessageText(rawText);
  applyMessageImages(cursor, event.message.role, images);
  if (event.message.role === "user" && !cursor.firstUser && content.length > 2 &&
    !content.startsWith("Windows PowerShell") && isMeaningfulUserText(content)) {
    cursor.firstUser = content.slice(0, MAX_MESSAGE_LENGTH);
  }
  if (event.message.role === "user" && content.length > 2 && isMeaningfulUserText(content)) {
    cursor.lastUser = content.slice(0, 300);
    cursor.lastUserFull = content.slice(0, MAX_MESSAGE_LENGTH);
    cursor.lastUserTs = eventTimestamp(event.timestamp);
  }
  if (event.message.role === "assistant" && content.length > 0) {
    cursor.lastMessage = content.slice(0, 300);
    cursor.lastAssistantMessage = content.slice(0, MAX_MESSAGE_LENGTH);
    cursor.lastAssistantTs = eventTimestamp(event.timestamp);
    if (content.trim()) {
      cursor.replyCount++;
      cursor.lastReplyAt = cursor.lastAssistantTs;
    }
  }
  cursor.lastTs = eventTimestamp(event.timestamp) || cursor.lastTs;
}

function rpiSessionFromCursor(cursor, stat) {
  const header = cursor.header;
  if (!header || header.kind !== "header" ||
      typeof header.id !== "string" || !header.id) return null;
  if (header.parentSessionId || header.legacyParentSessionPath) return null;
  const createdAt = Number(header.createdAt) || eventTimestamp(header.createdAt) || stat.mtimeMs;
  return {
    id: header.id,
    agent: "rpi",
    title: cursor.sessionName || cursor.firstUser || ("Session " + header.id.slice(0, 8)),
    cwd: header.cwd || null,
    workspaceId: null,
    createdAt,
    updatedAt: cursor.lastTs || createdAt,
    messageCount: cursor.messageCount,
    running: false,
    source: "rpi",
    replyCount: cursor.replyCount,
    lastReplyAt: cursor.lastReplyAt,
    firstMessage: cursor.firstUser,
    lastMessage: cursor.lastMessage,
    lastAssistantMessage: cursor.lastAssistantMessage,
    lastUserMessage: cursor.lastUser,
    lastUserMessageFull: cursor.lastUserFull,
    imageUrls: [...cursor.imageUrls],
    imagePaths: [...cursor.imagePaths],
    imageDataUrl: cursor.imageDataUrl,
    lastUserImageUrls: [...cursor.lastUserImageUrls],
    lastUserImagePaths: [...cursor.lastUserImagePaths],
    lastUserImageDataUrl: cursor.lastUserImageDataUrl,
    hasImage: Boolean(cursor.hasUserImage || cursor.lastUserImageUrls.length ||
      cursor.lastUserImagePaths.length ||
      cursor.lastUserImageDataUrl),
    lastUserAt: cursor.lastUserTs,
    lastAssistantAt: cursor.lastAssistantTs
  };
}

function resetCodexCursor(cursor) {
  cursor.meta = null;
  cursor.currentCwd = null;
  cursor.firstUser = null;
  cursor.lastMessage = null;
  cursor.lastAssistantMessage = null;
  cursor.lastUser = null;
  cursor.lastUserFull = null;
  cursor.messageCount = 0;
  cursor.replyCount = 0;
  cursor.lastReplyAt = null;
  cursor.lastTs = null;
  cursor.lastUserTs = null;
  cursor.lastAssistantTs = null;
  cursor.imageUrls = [];
  cursor.imagePaths = [];
  cursor.imageDataUrl = null;
  cursor.hasUserImage = false;
  cursor.lastUserImageUrls = [];
  cursor.lastUserImagePaths = [];
  cursor.lastUserImageDataUrl = null;
}

function processCodexLine(cursor, line) {
  let event;
  try { event = JSON.parse(line); } catch { return; }
  if (!event || typeof event !== "object") return;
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
  const rawText = extractMessageText(item.content);
  const images = extractImageSources(item.content, rawText);
  const text = cleanMessageText(rawText);
  applyMessageImages(cursor, item.role, images);
  cursor.messageCount++;
  if (item.role === "user" && !cursor.firstUser && text.length > 2 && isMeaningfulUserText(text)) {
    cursor.firstUser = text.slice(0, MAX_MESSAGE_LENGTH);
  }
  if (item.role === "user" && text.length > 2 && isMeaningfulUserText(text)) {
    cursor.lastUser = text.slice(0, 300);
    cursor.lastUserFull = text.slice(0, MAX_MESSAGE_LENGTH);
    cursor.lastUserTs = eventTimestamp(event.timestamp);
  }
  if (item.role === "assistant" && text.length > 0) {
    const isFinal = !item.phase || item.phase === "final_answer";
    if (isFinal) {
      cursor.lastMessage = text.slice(0, 300);
      cursor.lastAssistantMessage = text.slice(0, MAX_MESSAGE_LENGTH);
      cursor.lastAssistantTs = eventTimestamp(event.timestamp);
    }
    if (text.trim() && isFinal) {
      cursor.replyCount++;
      cursor.lastReplyAt = cursor.lastAssistantTs;
    }
  }
  if (event.timestamp) cursor.lastTs = new Date(event.timestamp).getTime();
}

function codexSessionFromCursor(cursor, stat) {
  const payload = cursor.meta;
  if (!payload || typeof payload.id !== "string" || !payload.id) return null;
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
    replyCount: cursor.replyCount,
    lastReplyAt: cursor.lastReplyAt,
    firstMessage: cursor.firstUser,
    lastMessage: cursor.lastMessage,
    lastAssistantMessage: cursor.lastAssistantMessage,
    lastUserMessage: cursor.lastUser,
    lastUserMessageFull: cursor.lastUserFull,
    imageUrls: [...cursor.imageUrls],
    imagePaths: [...cursor.imagePaths],
    imageDataUrl: cursor.imageDataUrl,
    lastUserImageUrls: [...cursor.lastUserImageUrls],
    lastUserImagePaths: [...cursor.lastUserImagePaths],
    lastUserImageDataUrl: cursor.lastUserImageDataUrl,
    hasImage: Boolean(cursor.hasUserImage || cursor.lastUserImageUrls.length ||
      cursor.lastUserImagePaths.length ||
      cursor.lastUserImageDataUrl),
    lastUserAt: cursor.lastUserTs,
    lastAssistantAt: cursor.lastAssistantTs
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
    } catch { continue; }
    for (const file of files) {
      const filePath = path.join(dirPath, file);
      try {
        candidates.push({ filePath, stat: fs.statSync(filePath) });
      } catch {}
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
    } catch {}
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
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath, depth + 1);
      } else if (entry.name.endsWith(".jsonl") && !entry.name.includes(".lock") && !entry.name.includes(".progress")) {
        try {
          candidates.push({ fullPath, stat: fs.statSync(fullPath) });
        } catch {}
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
    } catch {}
  }
  return [...latest.values()].filter(session => Boolean(session.firstMessage)).slice(0, limit);
}

function readFirstLine(filePath) {
  const handle = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.allocUnsafe(8192);
    const bytesRead = fs.readSync(handle, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0];
  } finally {
    fs.closeSync(handle);
  }
}

export function findRpiSessionFile(sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return null;
  const sessionsDir = path.join(os.homedir(), ".rpi", "sessions");
  if (!fs.existsSync(sessionsDir)) return null;
  for (const dir of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const dirPath = path.join(sessionsDir, dir.name);
    try {
      const files = fs.readdirSync(dirPath).filter(file =>
        file.endsWith(".jsonl") && !file.includes(".lock") && !file.includes(".progress") && file.includes(sessionId)
      );
      const candidates = files.map(file => {
        const filePath = path.join(dirPath, file);
        return { filePath, mtimeMs: fs.statSync(filePath).mtimeMs };
      }).sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const candidate of candidates) {
        try {
          const header = JSON.parse(readFirstLine(candidate.filePath));
          if (header?.kind === "header" && header.id === sessionId) {
            return { filePath: candidate.filePath, header };
          }
        } catch {}
      }
    } catch {}
  }
  return null;
}
