import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const logDecoder = new TextDecoder("utf8");
const sessionCursors = new Map();
const codexTitleCache = {};
const codexTitleCursor = createSessionCursor();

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

function statusFromTerminalTitle(title) {
  const value = String(title || "").trim();
  if (!value) return null;
  if (/^(?:[⠀-⣿]|⏳|⌛|✻|✳)/.test(value)) return "working";
  if (/^(?:⚠|❓|❔)/.test(value)) return "waiting";
  return null;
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
  const stat = fs.statSync(indexPath);
  try {
    await readSessionLogUpdates(indexPath, codexTitleCursor, stat,
      () => { for (const key of Object.keys(codexTitleCache)) delete codexTitleCache[key]; },
      line => {
        let event;
        try { event = JSON.parse(line); } catch (e) { return; }
        if (event.id && typeof event.thread_name === "string" && event.thread_name.trim()) {
          codexTitleCache[event.id] = event.thread_name.trim();
        }
      });
  } catch (e) {}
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
  try { event = JSON.parse(line); } catch (e) { return; }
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
  try { event = JSON.parse(line); } catch (e) { return; }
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

const runOrcaCli = promisify(execFile);

function orcaCliPath() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return "orca";
  return path.join(localAppData, "Programs", "orca", "resources", "bin", "orca.exe");
}

function collectTerminalPanes(value, output = []) {
  if (!value || typeof value !== "object") return output;
  if (value.type === "terminal" && value.handle) output.push(value);
  for (const child of [value.panes, ...(value.tabs || [])]) collectTerminalPanes(child, output);
  return output;
}

function isActiveTerminalPane(layout, terminalId) {
  const root = layout?.root;
  if (root?.type !== "group" || !Array.isArray(root.tabs)) return false;
  const tab = root.tabs.find(item => item.tabId === root.activeTabId);
  if (!tab) return false;
  const pane = collectTerminalPanes(tab.panes).find(item => item.handle === terminalId);
  return Boolean(pane && (pane.active === true || tab.activeLeafId === pane.leafId));
}

async function readTerminalLayout(workspaceId, report) {
  try {
    const { stdout } = await runOrcaCli(orcaCliPath(), [
      "terminal", "list", "--worktree", workspaceId,
      "--include-visual-layouts", "--json"
    ], { windowsHide: true, timeout: 5000 });
    const parsed = JSON.parse(stdout);
    return parsed?.result?.visualLayouts?.find(layout => layout.worktreeId === workspaceId) ||
      parsed?.result?.visualLayouts?.[0] || null;
  } catch (error) {
    report("terminal visual layout 读取失败", { workspaceId, error: error.message });
    return null;
  }
}

export default function activate(orca) {
  orca.log("RPI Sessions plugin activated");


  async function listAllAgents(workspaces, report) {
    const results = await Promise.allSettled(workspaces.map(async workspace => {
      const { agents } = await orca.host.call("agents.list", { workspaceId: workspace.id });
      return agents.map(agent => ({ ...agent, workspaceId: workspace.id }));
    }));
    if (report) results.forEach((result, index) => {
      report("agents.list", { workspaceId: workspaces[index].id, count: result.value?.length, error: result.reason?.message });
    });
    return {
      agents: results.flatMap(result => result.status === "fulfilled" ? result.value : []),
      incomplete: results.some(result => result.status === "rejected")
    };
  }

  function resolveTerminalState(agent) {
    return statusFromTerminalTitle(agent?.title) ||
      normalizeRuntimeStatus(agent?.mainAgent?.outcome || agent?.mainAgent?.state || agent?.state || agent?.status);
  }

  const opening = new Map();

  async function locateSession(input, report) {
    const inventory = await orca.host.call("workspace.list");
    const workspaces = inventory.workspaces;
    report("workspace.list", { count: workspaces.length, truncated: inventory.truncated });
    const { agents, incomplete } = await listAllAgents(workspaces, report);
    const matches = agents.filter(agent => agent.sessionId === input.id);
    const terminals = new Map(matches.filter(agent => agent.terminalId).map(agent => [agent.terminalId, agent]));
    const live = input.selectedTerminalId ? terminals.get(input.selectedTerminalId) :
      terminals.size === 1 ? terminals.values().next().value : null;
    report("按 sessionId 匹配", {
      candidates: matches.map(agent => ({ workspaceId: agent.workspaceId, terminalId: agent.terminalId,
        state: resolveTerminalState(agent), agent: agent.agent })),
      selected: live?.terminalId || null
    });
    if (live) return { ...live, workspace: workspaces.find(workspace => workspace.id === live.workspaceId) };
    if (input.selectedTerminalId) throw new Error("所选终端已失去会话关联，请重新双击选择。");
    if (terminals.size > 1) {
      report("同一会话匹配多个终端，等待选择");
      return { choices: Array.from(terminals.values(), ({ terminalId, workspaceId, title, state }) => ({
        terminalId, workspace: workspaces.find(workspace => workspace.id === workspaceId)?.name || workspaceId,
        title: title || "", state: statusFromTerminalTitle(title) || state || ""
      })) };
    }
    if (matches.length) return { running: true };
    if (inventory.truncated || !workspaces.length || incomplete) {
      throw new Error("工作区查询不完整，请稍后重试。");
    }

    if (input.agent === "rpi") {
      const stored = await orca.storage.get("term:rpi:" + input.id);
      report("RPI 缓存映射", { terminalId: stored });
      const lists = await Promise.all(workspaces.map(workspace =>
        orca.host.call("terminal.list", { workspaceId: workspace.id })
      ));
      for (const [index, list] of lists.entries()) {
        report("terminal.list", { workspaceId: workspaces[index].id, count: list.terminals.length, truncated: list.truncated });
        const terminal = list.terminals.find(term => term.title === "rpi " + input.id ||
          (term.id === stored && term.title === "rpi " + input.id.slice(0, 8)));
        if (terminal && !agents.some(agent => agent.terminalId === terminal.id && agent.sessionId)) {
          report("RPI 终端标题匹配", { terminalId: terminal.id, cached: terminal.id === stored });
          return { terminalId: terminal.id, title: terminal.title, workspaceId: workspaces[index].id, workspace: workspaces[index] };
        }
      }
      if (lists.some(list => list.truncated)) throw new Error("终端列表不完整，请稍后重试。");
    }

    const history = await orca.host.call("agent.listSessions", { limit: 200 });
    report("agent.listSessions", { count: history.sessions.length, truncated: history.truncated,
      matches: history.sessions.filter(session => session.sessionId === input.id).map(session => ({ running: session.running, workspaceId: session.workspaceId })) });
    if (history.sessions.some(session => session.sessionId === input.id && session.running)) {
      return { running: true };
    }
    return null;
  }

  async function focusSession(target, report) {
    const { terminalId, workspaceId } = target;
    const workspaceName = target.workspace?.name || target.workspace?.path || workspaceId;
    const terminalName = target.title ? target.title + " (" + terminalId + ")" : terminalId;
    const terminalState = statusFromTerminalTitle(target.title) || normalizeRuntimeStatus(target.state);
    report("工作区「" + workspaceName + "」找到终端 " + terminalName);
    const containsTarget = context => context?.terminals?.some(term => term.id === terminalId);
    const isOnlyVisibleTarget = context => context?.workspaceId === workspaceId &&
      containsTarget(context) && context.terminals.length === 1;
    let context = await orca.host.call("workspace.readContext");
    report("聚焦前 workspace.readContext", { workspaceId: context?.workspaceId, terminalIds: context?.terminals?.map(term => term.id), target: terminalId });
    if (context?.workspaceId === workspaceId) {
      const layout = await readTerminalLayout(workspaceId, report);
      const active = isActiveTerminalPane(layout, terminalId) || isOnlyVisibleTarget(context);
      report("当前终端状态", { workspaceId, target: terminalId, active: active,
        layoutFound: Boolean(layout), onlyVisibleTarget: isOnlyVisibleTarget(context) });
      if (active) {
        report("目标已是当前终端，无需聚焦");
        return { ok: true, terminalId, existing: true, alreadyFocused: true };
      }
    }
    if (!containsTarget(context)) {
      report("正在切换到工作区「" + workspaceName + "」");
      await orca.host.call("workspace.open", { workspaceId });
      for (let attempt = 0; attempt < 20; attempt++) {
        context = await orca.host.call("workspace.readContext");
        if (containsTarget(context)) break;
        await new Promise(resolve => setTimeout(resolve, 75));
      }
      if (!containsTarget(context)) throw new Error("工作区尚未显示目标终端，请稍后重试。");
      report("已切换到工作区「" + workspaceName + "」");
      if (target.agent === "codex") {
        const layout = await readTerminalLayout(workspaceId, report);
        if (isActiveTerminalPane(layout, terminalId) || isOnlyVisibleTarget(context)) {
          report("工作区切换后目标已是当前终端，无需重复聚焦");
          return { ok: true, terminalId, existing: true, alreadyFocused: true };
        }
        report("跳过 terminal.focus", { terminalId, state: terminalState,
          reason: "workspace.open may already activate a Windows Codex TUI; repeated focus can exit it" });
        return { ok: true, terminalId, existing: true, focusDeferred: true, state: terminalState };
      }
    } else {
      report("已在工作区「" + workspaceName + "」，无需切换");
    }
    if (target.agent === "codex" && (terminalState === "working" || terminalState === "waiting")) {
      const layout = await readTerminalLayout(workspaceId, report);
      if (layout && isActiveTerminalPane(layout, terminalId)) {
        report("目标已是当前终端，无需聚焦");
        return { ok: true, terminalId, existing: true, alreadyFocused: true };
      }
      report("跳过 terminal.focus", { terminalId, state: terminalState,
        reason: "visual layout unavailable; Windows Codex TUI focus reporting can exit the active session" });
      return { ok: true, terminalId, existing: true, focusDeferred: true, state: terminalState };
    }
    const preFocusLayout = await readTerminalLayout(workspaceId, report);
    if (isActiveTerminalPane(preFocusLayout, terminalId) || isOnlyVisibleTarget(context)) {
      report("terminal.focus 前目标已是当前终端，已跳过");
      return { ok: true, terminalId, existing: true, alreadyFocused: true };
    }
    report("调用 terminal.focus", { workspaceId, terminalId });
    const result = await orca.host.call("terminal.focus", { terminalId });
    report("terminal.focus 返回", { terminalId, focused: result?.focused });
    if (!result?.focused) throw new Error("Orca 未确认终端聚焦，请重试。");
    const title = context.terminals.find(term => term.id === terminalId)?.title;
    report("已聚焦终端 " + (title || terminalName));
    return { ok: true, terminalId, existing: true };
  }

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
      runningAgents = (await listAllAgents(workspaces)).agents;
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
        const storedStatus = override ? normalizeRuntimeStatus(override) : null;
        session.status = storedStatus === "working" ? null : storedStatus;
      } catch (err) {
        session.unread = true;
      }
      const runningAgent = agentsBySessionId.get(session.id) ||
        (session.terminalId && agentsByTerminalId.get(session.terminalId));
      const runtimeStatus = resolveTerminalState(runningAgent);
      session.status = runtimeStatus || session.status || "done";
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

  orca.panels.handle("sessions.runtime", async () => {
    const inventory = await orca.host.call("workspace.list");
    const { agents, incomplete } = await listAllAgents(inventory.workspaces);
    return {
      at: Date.now(),
      incomplete,
      agents: agents.map(agent => ({
        agent: agent.agent,
        sessionId: agent.sessionId || null,
        terminalId: agent.terminalId || null,
        workspaceId: agent.workspaceId,
        state: resolveTerminalState(agent),
        title: agent.title || null
      }))
    };
  });

  orca.panels.handle("sessions.catalog", async input => {
    const limit = Math.max(1, Number(input?.limit) || 10);
    const days = Number(input?.days) > 0 ? Number(input.days) : null;
    const cutoff = days ? Date.now() - days * 86400000 : 0;
    const agent = input?.agent || "all";
    const sessions = [];
    if (agent !== "codex") {
      sessions.push(...await scanRpiSessions(limit, cutoff));
    }
    if (agent !== "rpi") {
      sessions.push(...await scanCodexSessions(limit, cutoff));
    }
    const localBySessionId = new Map(sessions.map(session => [session.id, session]));
    if (orca.host.has("agent.listSessions")) {
      const result = await orca.host.call("agent.listSessions", { limit: 200 });
      for (const historySession of result.sessions) {
        const local = localBySessionId.get(historySession.sessionId);
        if (!local) continue;
        local.workspaceId = historySession.workspaceId || local.workspaceId;
        local.branch = historySession.branch || local.branch || null;
        local.hostId = historySession.hostId || null;
        local.running = Boolean(historySession.running);
        if (!local.title && historySession.title) local.title = historySession.title;
        if (historySession.updatedAt) local.updatedAt = historySession.updatedAt;
        if (historySession.messageCount != null) local.messageCount = historySession.messageCount;
      }
    }
    sessions.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    return { available: true, truncated: false, sessions: sessions.slice(0, limit) };
  });

  orca.panels.handle("sessions.markRead", async (input) => {
    if (!input?.id || !input?.agent) throw new Error("id and agent required");
    await orca.storage.set("read:" + input.agent + ":" + input.id, String(Date.now()));
    return { ok: true };
  });

  function openSession(input, allowStart, context) {
    if (!input?.id || !["codex", "rpi"].includes(input.agent)) throw new Error("Invalid session");
    const key = input.agent + ":" + input.id;
    const traceId = input.traceId || Date.now().toString(36);
    const start = Date.now();
    const report = (step, details) => {
      const message = "[" + traceId + " +" + (Date.now() - start) + "ms] " + step + (details ? " " + JSON.stringify(details) : "");
      orca.log(message);
      orca.panels.post("sessions.progress", { message }, { panel: context.panel.id });
    };
    report("收到打开请求", { sessionId: input.id, agent: input.agent, allowStart, panel: context.panel.id });
    if (opening.has(key)) {
      report("合并进行中的同会话请求");
      return opening.get(key);
    }
    const operation = locateSession(input, report).then(target => {
      if (target?.choices) return { ok: false, choices: target.choices };
      if (target?.terminalId) return focusSession(target, report);
      if (target?.running) return { ok: false, running: true };
      if (!allowStart) return { ok: false, needsResume: true };
      report("仍未找到运行记录，正在恢复会话");
      return startSession(input, report);
    }).then(result => {
      report("请求完成", result);
      return result;
    }, error => {
      report("请求失败", { code: error.code, message: error.message });
      throw error;
    }).finally(() => opening.delete(key));
    opening.set(key, operation);
    return operation;
  }

  orca.panels.handle("sessions.focus", (input, context) => openSession(input, false, context));
  orca.panels.handle("sessions.resume", (input, context) => openSession(input, input?.confirmed === true, context));

  async function startSession(input, report) {
    const storageKey = "term:" + input.agent + ":" + input.id;
    if (input.agent === "codex") {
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
          wsId = context?.workspaceId || context?.workspace?.id;
        } catch (e) {
          orca.log("codex workspace.readContext failed: " + e.message);
        }
      }
      if (!wsId) throw new Error("No workspace available");
      report("调用 agent.resume", { workspaceId: wsId, sessionId: input.id });
      const result = await orca.host.call("agent.resume", {
        workspaceId: wsId, agent: "codex", sessionId: input.id
      });
      orca.log("codex resume: started=" + result.started + " term=" + result.terminalId);
      report("agent.resume 返回", { started: result.started, terminalId: result.terminalId });
      await orca.storage.set(storageKey, result.terminalId);
      await focusSession({ workspaceId: wsId, terminalId: result.terminalId, workspace: ws.workspaces.find(workspace => workspace.id === wsId) }, report);
      return { ok: true, terminalId: result.terminalId, started: result.started };
    }

    if (input.agent === "rpi") {
      if (!/^[a-zA-Z0-9_-]+$/.test(input.id)) throw new Error("Invalid RPI session id");
      const titleMatch = "rpi " + input.id;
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
      report("调用 terminal.create 执行 RPI 恢复", { workspaceId, sessionId: input.id });
      const result = await orca.host.call("terminal.create", {
        workspaceId: workspaceId,
        title: titleMatch,
        command: cmd
      });
      orca.log("terminal created: " + result.terminalId);
      report("terminal.create 返回", { terminalId: result.terminalId });
      await orca.storage.set(storageKey, result.terminalId);
      await focusSession({ workspaceId, terminalId: result.terminalId, workspace: ws.workspaces.find(workspace => workspace.id === workspaceId) }, report);
      return { ok: true, terminalId: result.terminalId, existing: false };
    }

    throw new Error("Unknown agent: " + input.agent);
  }

  orca.commands.register("rpi-sessions.refresh", async () => {
    orca.panels.post("sessions.refreshed", {});
    return "Refreshed";
  });

  orca.events.on("agent.status.changed", payload => {
    orca.panels.post("sessions.runtime", payload);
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
        let cursor = sessionCursors.get(filePath);
        if (!cursor) {
          cursor = createSessionCursor();
          sessionCursors.set(filePath, cursor);
        }
        await readSessionLogUpdates(filePath, cursor, stat, resetRpiCursor, line => {
          processRpiLine(cursor, line);
        });
        const session = rpiSessionFromCursor(cursor, stat);
        if (session && (!cutoff || session.updatedAt >= cutoff)) latest.set(session.id, session);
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
        let cursor = sessionCursors.get(candidate.fullPath);
        if (!cursor) {
          cursor = createSessionCursor();
          sessionCursors.set(candidate.fullPath, cursor);
        }
        await readSessionLogUpdates(candidate.fullPath, cursor, stat, resetCodexCursor, line => {
          processCodexLine(cursor, line);
        });
        const session = codexSessionFromCursor(cursor, stat);
        if (session && (!cutoff || session.updatedAt >= cutoff)) latest.set(session.id, session);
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
