import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import readline from "node:readline/promises";

function norm(p) {
  return p ? p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : "";
}

function normalizeRuntimeStatus(value) {
  const text = String(value || "").toLowerCase();
  if (/(failure|failed|error|crash|abort)/.test(text)) return "failed";
  if (/(success|completed|complete|done|finished)/.test(text)) return "done";
  if (/(permission|approval|waiting|blocked|paused|asking|ask|question|input)/.test(text)) return "waiting";
  if (/(working|running|thinking|busy|active)/.test(text)) return "working";
  return "done";
}

function isMeaningfulUserText(text) {
  const value = text.trim();
  if (!value) return false;
  return !(
    value.startsWith("# AGENTS.md instructions") ||
    value.startsWith("<environment_context>") ||
    value.startsWith("<ENVIRONMENT_CONTEXT>") ||
    value.startsWith("<user_instructions>") ||
    value.startsWith("<turn_aborted>") ||
    value.startsWith("Side conversation boundary.")
  );
}

async function readCodexTitles() {
  const indexPath = path.join(os.homedir(), ".codex", "session_index.jsonl");
  if (!fs.existsSync(indexPath)) return {};
  const titles = {};
  try {
    const reader = readline.createInterface({
      input: fs.createReadStream(indexPath, { encoding: "utf8" }),
      crlfDelay: Infinity
    });
    for await (const line of reader) {
      let event;
      try { event = JSON.parse(line); } catch (e) { continue; }
      if (event.id && typeof event.thread_name === "string" && event.thread_name.trim()) {
        titles[event.id] = event.thread_name.trim();
      }
    }
  } catch (e) {}
  return titles;
}

function resolveMovedCwd(cwd, workspaces) {
  if (!cwd) return cwd;
  const oldName = path.basename(cwd).toLowerCase();
  const candidates = workspaces.filter(function(workspace) {
    return workspace.path && fs.existsSync(workspace.path) && path.basename(workspace.path).toLowerCase() === oldName;
  });
  if (candidates.length === 1) return candidates[0].path;

  const oldSegments = norm(cwd).split("/").filter(Boolean);
  let best = null;
  let bestScore = 0;
  let ties = 0;
  for (const workspace of workspaces) {
    if (!workspace.path || !fs.existsSync(workspace.path)) continue;
    const newSegments = norm(workspace.path).split("/").filter(Boolean);
    let score = 0;
    while (score < oldSegments.length && score < newSegments.length &&
      oldSegments[oldSegments.length - 1 - score] === newSegments[newSegments.length - 1 - score]) {
      score++;
    }
    if (score > bestScore) {
      best = workspace;
      bestScore = score;
      ties = 1;
    } else if (score === bestScore && score > 0) {
      ties++;
    }
  }
  return bestScore > 0 && ties === 1 ? best.path : cwd;
}

export default function activate(orca) {
  orca.log("RPI Sessions plugin activated");

  orca.panels.handle("sessions.list", async (input) => {
    const limit = Math.max(1, Number(input?.limit) || 10);
    const days = Number(input?.days) > 0 ? Number(input.days) : null;
    const cutoff = days ? Date.now() - days * 86400000 : 0;
    const agent = input?.agent || "all";
    const sessions = [];
    if (agent !== "codex") {
      try {
        const rpiSessions = await scanRpiSessions(limit, cutoff);
        sessions.push(...rpiSessions);
        orca.log(`scan rpi: sessions=${rpiSessions.length}`);
      } catch (err) {
        orca.log(`rpi scan error: ${err.message}`);
      }
    }
    if (agent !== "rpi") {
      try {
        const codexSessions = await scanCodexSessions(limit, cutoff);
        sessions.push(...codexSessions);
        orca.log(`scan codex: sessions=${codexSessions.length}`);
      } catch (err) {
        orca.log(`codex scan error: ${err.message}`);
      }
    }

    let workspaces = [];
    try {
      const workspaceResult = await orca.host.call("workspace.list");
      workspaces = workspaceResult?.workspaces || [];
    } catch (err) {
      orca.log(`workspace list for cwd refresh failed: ${err.message}`);
    }
    for (const session of sessions) {
      session.cwd = resolveMovedCwd(session.cwd, workspaces);
    }

    let runningAgents = [];
    try {
      const agentResult = await orca.host.call("agents.list");
      runningAgents = agentResult?.agents || agentResult || [];
    } catch (err) {
      orca.log(`agents list for status failed: ${err.message}`);
    }
    const agentsBySessionId = new Map();
    const agentsByTerminalId = new Map();
    for (const runningAgent of runningAgents) {
      if (runningAgent?.sessionId) agentsBySessionId.set(String(runningAgent.sessionId), runningAgent);
      if (runningAgent?.terminalId) agentsByTerminalId.set(String(runningAgent.terminalId), runningAgent);
    }

    await Promise.all(sessions.map(async function(session) {
      const readKey = "read:" + session.agent + ":" + session.id;
      const termKey = "term:" + session.agent + ":" + session.id;
      try {
        const readAt = Number(await orca.storage.get(readKey)) || 0;
        const updatedAt = session.updatedAt || session.createdAt || 0;
        session.unread = updatedAt > readAt;
        session.terminalId = await orca.storage.get(termKey) || null;
        const override = await orca.storage.get("status:" + session.agent + ":" + session.id);
        session.status = override || null;
      } catch (err) {
        session.unread = true;
      }
      const runningAgent = agentsBySessionId.get(session.id) ||
        (session.terminalId && agentsByTerminalId.get(session.terminalId));
      const runtime = runningAgent?.mainAgent?.outcome || runningAgent?.mainAgent?.state ||
        runningAgent?.state || runningAgent?.status;
      session.status = normalizeRuntimeStatus(session.status || runtime);
    }));



















    sessions.sort(function(a, b) {
      return (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0);
    });
    return sessions.slice(0, limit);
  });

  orca.panels.handle("sessions.setStatus", async (input) => {
    if (!input?.id || !input?.agent || !input?.status) throw new Error("id, agent and status required");
    const status = normalizeRuntimeStatus(input.status);
    await orca.storage.set("status:" + input.agent + ":" + input.id, status);
    return { ok: true, status };
  });

  orca.panels.handle("sessions.markRead", async (input) => {
    if (!input?.id || !input?.agent) throw new Error("id and agent required");
    await orca.storage.set("read:" + input.agent + ":" + input.id, String(Date.now()));
    return { ok: true };
  });

  orca.panels.handle("sessions.resume", async (input) => {
    if (!input || !input.id || !input.agent) throw new Error("id and agent required");
    orca.log("resume: agent=" + input.agent + " id=" + input.id + " ws=" + input.workspaceId);
    const storageKey = "term:" + input.agent + ":" + input.id;

    if (input.agent === "codex") {
      const stored = await orca.storage.get(storageKey);
      if (stored && typeof stored === "string") {
        try {
          const focused = await orca.host.call("terminal.focus", { terminalId: stored });
          if (focused.focused) {
            orca.log("codex focused stored terminal: " + stored);
            return { ok: true, terminalId: stored, existing: true };
          }
        } catch (e) {
          orca.log("codex stored terminal unavailable: " + e.message);
        }
      }

      const ws = await orca.host.call("workspace.list");
      let wsId = input.workspaceId;
      if (!wsId) {
        const nCwd = norm(input.cwd);
        for (const workspace of ws.workspaces) {
          const workspacePath = norm(workspace.path);
          if (nCwd && workspacePath && (nCwd.startsWith(workspacePath) || workspacePath.startsWith(nCwd))) {
            wsId = workspace.id;
            orca.log("codex matched workspace: " + wsId + " path=" + workspace.path);
            break;
          }
        }
      }
      if (!wsId) {
        try {
          const context = await orca.host.call("workspace.readContext");
          if (context?.workspace?.id) {
            wsId = context.workspace.id;
            orca.log("codex using focused workspace: " + wsId + " path=" + context.workspace.path);
          }
        } catch (e) {
          orca.log("codex workspace.readContext failed: " + e.message);
        }
      }
      if (!wsId) throw new Error("No workspace available");
      const result = await orca.host.call("agent.resume", {
        workspaceId: wsId, agent: "codex", sessionId: input.id
      });
      orca.log("codex resume: started=" + result.started + " term=" + result.terminalId);
      await orca.storage.set(storageKey, result.terminalId);
      try { await orca.host.call("terminal.focus", { terminalId: result.terminalId }); } catch (e) {}
      return { ok: true, terminalId: result.terminalId, started: result.started };
    }

    if (input.agent === "rpi") {
      const titleMatch = "rpi " + input.id.slice(0, 8);
      orca.log("rpi resume: title=" + titleMatch);

      try {
        const wsList = await orca.host.call("workspace.list");
        for (const w of wsList.workspaces) {
          try {
            const terms = await orca.host.call("terminal.list", { workspaceId: w.id });
            for (const t of terms.terminals) {
              if (t.title && t.title.indexOf(titleMatch) !== -1) {
                orca.log("found existing terminal: ws=" + w.id + " term=" + t.id);
                await orca.host.call("terminal.focus", { terminalId: t.id });
                await orca.storage.set(storageKey, t.id);
                return { ok: true, terminalId: t.id, existing: true };
              }
            }
          } catch (e) { /* skip workspace */ }
        }
      } catch (e) {
        orca.log("workspace.list failed: " + e.message);
      }

      const stored = await orca.storage.get(storageKey);
      if (stored && typeof stored === "string") {
        try {
          const fr = await orca.host.call("terminal.focus", { terminalId: stored });
          if (fr.focused) {
            orca.log("focused stored terminal: " + stored);
            return { ok: true, terminalId: stored, existing: true };
          }
        } catch (e) { /* terminal gone */ }
      }

      const sessionFile = findRpiSessionFile(input.id);
      if (!sessionFile) throw new Error("Session file not found: " + input.id);
      const header = JSON.parse(fs.readFileSync(sessionFile, "utf8").split("\n")[0]);
      const cwd = input.cwd && fs.existsSync(input.cwd) ? input.cwd : header.cwd;
      orca.log("rpi new terminal: cwd=" + cwd);

      const ws = await orca.host.call("workspace.list");
      let workspaceId = input.workspaceId;
      if (!workspaceId) {
        const nCwd = norm(cwd);
        for (const w of ws.workspaces) {
          const wp = norm(w.path);
          if (nCwd && wp && (nCwd.indexOf(wp) === 0 || wp.indexOf(nCwd) === 0)) {
            workspaceId = w.id;
            orca.log("matched ws: " + workspaceId);
            break;
          }
        }
      }
      if (!workspaceId && ws.workspaces.length > 0) {
        workspaceId = ws.workspaces[0].id;
        orca.log("fallback ws: " + workspaceId);
      }
      if (!workspaceId) throw new Error("No workspace available");

      const sessionDir = path.join(os.homedir(), ".rpi", "sessions");
      const cmd = `rpi --session-dir "${sessionDir}" --session ${input.id}`;
      orca.log("creating terminal: ws=" + workspaceId + " cmd=" + cmd);
      const result = await orca.host.call("terminal.create", {
        workspaceId: workspaceId,
        title: titleMatch,
        command: cmd
      });
      orca.log("terminal created: " + result.terminalId);
      await orca.storage.set(storageKey, result.terminalId);
      try { await orca.host.call("terminal.focus", { terminalId: result.terminalId }); } catch (e) {}
      return { ok: true, terminalId: result.terminalId, existing: false };
    }

    throw new Error("Unknown agent: " + input.agent);
  });

  orca.commands.register("rpi-sessions.refresh", async () => {
    orca.panels.post("sessions.refreshed", {});
    return "Refreshed";
  });

  async function scanRpiSessions(limit, cutoff) {
    const sessionsDir = path.join(os.homedir(), ".rpi", "sessions");
    if (!fs.existsSync(sessionsDir)) return [];
    const latest = new Map();
    const candidates = [];
    const dirs = fs.readdirSync(sessionsDir, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = path.join(sessionsDir, dir.name);
      let files;
      try {
        files = fs.readdirSync(dirPath).filter(function(f) {
          return f.endsWith(".jsonl") && f.indexOf(".lock") === -1 && f.indexOf(".progress") === -1;
        });
      } catch (e) { continue; }
      for (const file of files) {
        const filePath = path.join(dirPath, file);
        try {
          candidates.push({ filePath, stat: fs.statSync(filePath) });
        } catch (e) {}
      }
    }
    candidates.sort(function(a, b) {
      return b.stat.mtimeMs - a.stat.mtimeMs;
    });
    const maxScan = Math.min(candidates.length, Math.max(limit * 3, limit + 20));
    let scanned = 0;
    for (const candidate of candidates) {
      if (latest.size >= limit || scanned >= maxScan) break;
      if (cutoff && candidate.stat.mtimeMs < cutoff) break;
      scanned++;
      const filePath = candidate.filePath;
      const stat = candidate.stat;
      try {
        let header = null;
        let firstUser = null;
        let sessionName = null;
        let lastMsg = null;
        let msgCount = 0;
        let lastTs = null;
        const reader = readline.createInterface({
          input: fs.createReadStream(filePath, { encoding: "utf8" }),
          crlfDelay: Infinity
        });

        let lineIndex = 0;
        for await (const line of reader) {
          let event;
          try { event = JSON.parse(line); } catch (e) { lineIndex++; continue; }
          if (lineIndex === 0) {
            header = event;
          } else if (event.kind === "fact" && event.fact === "name") {
            sessionName = typeof event.name === "string" ? event.name.trim() : null;
          } else if (event.kind === "entry" && event.message && event.message.role) {
            msgCount++;
            const content = typeof event.message.content === "string" ? event.message.content : "";
            if (event.message.role === "user" && !firstUser && content.length > 2 && !content.startsWith("Windows PowerShell") && isMeaningfulUserText(content)) {
              firstUser = content.slice(0, 500);
            }
            if (event.message.role === "assistant" && content.length > 0) lastMsg = content.slice(0, 300);
            if (event.timestamp) lastTs = event.timestamp;
          }
          lineIndex++;
        }

        if (!header || header.kind !== "header") continue;
        if (header.parentSessionId || header.legacyParentSessionPath) continue;
        lastTs = Number(lastTs) || Number(header.createdAt) || stat.mtimeMs;
        if (cutoff && lastTs < cutoff) continue;
        latest.set(header.id, {
          id: header.id,
          agent: "rpi",
          title: sessionName || firstUser || ("Session " + header.id.slice(0, 8)),
          cwd: header.cwd || null,
          workspaceId: null,
          createdAt: header.createdAt,
          updatedAt: lastTs,
          messageCount: msgCount,
          running: false,
          source: "rpi",
          firstMessage: firstUser,
          lastMessage: lastMsg
        });
      } catch (e3) {}
    }
    return [...latest.values()].filter(function(s) {
      return Boolean(s.firstMessage);
    });
  }

  async function scanCodexSessions(limit, cutoff) {
    const sessionsDir = path.join(os.homedir(), ".codex", "sessions");
    if (!fs.existsSync(sessionsDir)) return [];
    const codexTitles = await readCodexTitles();
    const latest = new Map();
    const candidates = [];
    const maxDepth = 5;

    async function walk(dir, depth) {
      if (depth > maxDepth) return;
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
      for (const entry of entries) {
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(fullPath, depth + 1);
        } else if (entry.name.endsWith(".jsonl") && entry.name.indexOf(".lock") === -1 && entry.name.indexOf(".progress") === -1) {
          try {
            candidates.push({ fullPath, stat: fs.statSync(fullPath) });
          } catch (e) {}
        }
      }
    }

    await walk(sessionsDir, 0);
    candidates.sort(function(a, b) {
      return b.stat.mtimeMs - a.stat.mtimeMs;
    });
    const maxScan = Math.min(candidates.length, Math.max(limit * 3, limit + 20));
    let scanned = 0;
    for (const candidate of candidates) {
      if (latest.size >= limit || scanned >= maxScan) break;
      if (cutoff && candidate.stat.mtimeMs < cutoff) break;
      scanned++;

      try {
        const stat = candidate.stat;
        const reader = readline.createInterface({
          input: fs.createReadStream(candidate.fullPath, { encoding: "utf8" }),
          crlfDelay: Infinity
        });
        let meta = null;
        let firstUser = null;
        let lastMsg = null;
        let msgCount = 0;
        let lastTs = null;
        let currentCwd = null;

        for await (const line of reader) {
          let event;
          try { event = JSON.parse(line); } catch (e) { continue; }

          if (event.type === "session_meta") {
            meta = event.payload;
            continue;
          }
          if (event.type === "turn_context" && event.payload?.cwd) {
            currentCwd = event.payload.cwd;
            continue;
          }
          if (event.type !== "response_item" || !event.payload || !event.payload.role) continue;

          const item = event.payload;
          const texts = Array.isArray(item.content) ? item.content : [];
          const text = texts
            .filter(function(t) { return t.type === "input_text" || t.type === "output_text"; })
            .map(function(t) { return t.text; })
            .join(" ");
          msgCount++;
          if (item.role === "user" && !firstUser && text.length > 2 && isMeaningfulUserText(text)) {
            firstUser = text.slice(0, 500);
          }
          if (item.role === "assistant" && text.length > 0) lastMsg = text.slice(0, 300);
          if (event.timestamp) lastTs = new Date(event.timestamp).getTime();
        }

        if (!meta || !meta.id) continue;
        if (meta.source && meta.source.subagent) continue;

        const payload = meta;
        if (!payload || !payload.id) continue;
        latest.set(payload.id, {
          id: payload.id,
          agent: "codex",
          title: codexTitles[payload.id] || firstUser || ("Codex " + payload.id.slice(0, 8)),
          cwd: currentCwd || payload.cwd || null,
          workspaceId: null,
          createdAt: payload.timestamp ? new Date(payload.timestamp).getTime() : stat.mtimeMs,
          updatedAt: Number(lastTs) || stat.mtimeMs,
          messageCount: msgCount,
          running: false,
          source: "codex",
          firstMessage: firstUser,
          lastMessage: lastMsg
        });
      } catch (e4) {}
    }

    return [...latest.values()].filter(function(s) {
      return Boolean(s.firstMessage);
    }).slice(0, limit);
  }

  function findRpiSessionFile(sessionId) {
    const sessionsDir = path.join(os.homedir(), ".rpi", "sessions");
    if (!fs.existsSync(sessionsDir)) return null;
    const dirs = fs.readdirSync(sessionsDir, { withFileTypes: true });
    for (const dir of dirs) {
      if (!dir.isDirectory()) continue;
      const dirPath = path.join(sessionsDir, dir.name);
      try {
        const files = fs.readdirSync(dirPath).filter(function(f) {
          return f.endsWith(".jsonl") && f.indexOf(".lock") === -1 && f.indexOf(".progress") === -1 && f.indexOf(sessionId) !== -1;
        });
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
      } catch (e) {}
    }
    return null;
  }
}
