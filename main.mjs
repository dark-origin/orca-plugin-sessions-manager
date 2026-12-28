import { createAgentRuntime } from "./src/agent-runtime.js";
import { scanCodexSessions, scanRpiSessions } from "./src/session-catalog.js";
import { normalizeRuntimeStatus } from "./src/status.js";
import { resolveMovedCwd } from "./src/workspace-paths.js";
import { watchSessionFiles } from "./src/session-watcher.js";

const AGENT_FILTERS = new Set(["all", "codex", "rpi"]);
const STATUS_FILTERS = new Set(["all", "working", "done", "failed", "waiting"]);
const SESSION_AGENTS = new Set(["codex", "rpi"]);
const MAX_LIMIT = 1000;
const workerDisposables = [];
let closeSessionWatcher = null;

function parseListQuery(input) {
  const limitValue = Number(input?.limit ?? MAX_LIMIT);
  if (!Number.isFinite(limitValue) || limitValue < 1) {
    throw new Error("limit must be a positive number");
  }
  const limit = Math.min(MAX_LIMIT, Math.floor(limitValue));
  const daysValue = Number(input?.days ?? 0);
  if (!Number.isFinite(daysValue) || daysValue < 0) {
    throw new Error("days must be a non-negative number");
  }
  const days = daysValue > 0 ? daysValue : null;
  const agent = input?.agent ?? "all";
  if (!AGENT_FILTERS.has(agent)) throw new Error("unknown agent filter: " + agent);
  const status = input?.status ?? "all";
  if (!STATUS_FILTERS.has(status)) throw new Error("unknown status filter: " + status);
  return {
    limit,
    days,
    cutoff: days ? Date.now() - days * 86400000 : 0,
    agent,
    status,
    scanLimit: status === "all" ? limit : Math.min(Math.max(limit * 4, limit + 20), 2000)
  };
}

function sortByUpdated(sessions) {
  return sessions.sort((a, b) =>
    (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
  );
}

let scanQueue = Promise.resolve();

function scanSessions(agent, limit, cutoff) {
  const run = async () => {
    const scans = [];
    if (agent !== "codex") scans.push(scanRpiSessions(limit, cutoff));
    if (agent !== "rpi") scans.push(scanCodexSessions(limit, cutoff));
    const results = await Promise.allSettled(scans);
    const sessions = results.flatMap(result => result.status === "fulfilled" ? result.value : []);
    const errors = results.filter(result => result.status === "rejected");
    if (!sessions.length && errors.length) throw errors[0].reason;
    return sessions;
  };
  const result = scanQueue.then(run, run);
  scanQueue = result.catch(() => {});
  return result;
}

function matchesStatus(session, status) {
  return status === "all" || session.status === status;
}

function assertSessionRef(input) {
  if (!input || typeof input.id !== "string" || !input.id ||
      input.id.length > 200 || /\p{Cc}/u.test(input.id) ||
      !SESSION_AGENTS.has(input.agent)) {
    throw new Error("valid id and agent required");
  }
}

async function mergeOrcaHistory(orca, sessions) {
  if (!orca.host.has("agent.listSessions")) return;
  const result = await orca.host.call("agent.listSessions", { limit: 200 });
  const localBySessionId = new Map(sessions.map(session => [session.id, session]));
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

async function readStoredSessionState(orca, session) {
  const keyPrefix = session.agent + ":" + session.id;
  const [readValue, terminalValue, override] = await Promise.all([
    orca.storage.get("read:" + keyPrefix),
    orca.storage.get("term:" + keyPrefix),
    orca.storage.get("status:" + keyPrefix)
  ]);
  const readAt = Number(readValue) || 0;
  const updatedAt = session.updatedAt || session.createdAt || 0;
  session.unread = updatedAt > readAt;
  session.terminalId = typeof terminalValue === "string" && terminalValue ? terminalValue : null;
  const storedStatus = override ? normalizeRuntimeStatus(override) : null;
  session.status = storedStatus === "working" ? null : storedStatus;
}

function applyRuntimeStatus(sessions, runningAgents, agentRuntime) {
  const agentsBySessionId = new Map();
  const agentsByTerminalId = new Map();
  for (const agent of runningAgents) {
    if (agent?.sessionId) agentsBySessionId.set(String(agent.sessionId), agent);
    if (agent?.terminalId) agentsByTerminalId.set(String(agent.terminalId), agent);
  }
  for (const session of sessions) {
    const terminalAgent = session.terminalId
      ? agentsByTerminalId.get(String(session.terminalId))
      : null;
    const runningAgent = agentsBySessionId.get(session.id) ||
      (agentMatchesSession(terminalAgent, session) ? terminalAgent : null);
    if (runningAgent?.terminalId) session.terminalId = runningAgent.terminalId;
    if (runningAgent?.workspaceId && !session.workspaceId) {
      session.workspaceId = runningAgent.workspaceId;
    }
    session.status = agentRuntime.resolveTerminalState(runningAgent) || session.status || "done";
  }
}

function agentMatchesSession(agent, session) {
  return Boolean(agent && (agent.sessionId === session.id ||
    (!agent.sessionId && session.agent === "rpi")));
}

function cleanTerminalLine(value) {
  return String(value || "")
    .replace(/\p{Cc}\][^\p{Cc}]*(?:\p{Cc}\\|\p{Cc})/gu, "")
    .replace(/\p{Cc}\[[?0-9;]*[A-Za-z]/gu, "")
    .replace(/\p{Cc}/gu, "")
    .replace(/^(?:[\s⠀-⣿⏳⌛✻✳⚠❓❔•·▌❯›>])+/, "")
    .trim();
}

function isTerminalChrome(value) {
  const text = String(value || "").trim();
  return !text || /^(?:Tip:|To continue:|Use .+ to)/i.test(text);
}

function summarizeTerminalOutput(lines) {
  const original = [];
  const normalized = [];
  (lines || []).forEach(line => {
    const value = cleanTerminalLine(line);
    if (isTerminalChrome(value)) return;
    original.push(line);
    normalized.push(value);
  });
  let userBoundary = -1;
  normalized.forEach((value, index) => {
    if (/^(?:❯|›|>|▌)\s/.test(String(original[index] || ""))) userBoundary = index;
  });
  return normalized.slice(Math.max(userBoundary + 1, normalized.length - 8)).join(" / ");
}

function terminalSignature(value) {
  let hash = 2166136261;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36);
}

export default function activate(orca) {
  orca.log("RPI Sessions plugin activated");
  const agentRuntime = createAgentRuntime(orca);
  closeSessionWatcher = watchSessionFiles(payload => {
    orca.panels.post("sessions.changed", payload);
  }, 30000);

  orca.panels.handle("sessions.list", async input => {
    const query = parseListQuery(input);
    let sessions = [];
    try {
      sessions = await scanSessions(query.agent, query.scanLimit, query.cutoff);
      orca.log("scan sessions: rpi=" +
        sessions.filter(session => session.agent === "rpi").length +
        " codex=" + sessions.filter(session => session.agent === "codex").length
      );
    } catch (error) {
      orca.log("session scan error: " + error.message);
      throw error;
    }

    let workspaces = [];
    try {
      workspaces = (await orca.host.call("workspace.list"))?.workspaces || [];
    } catch (error) {
      orca.log("workspace list for cwd refresh failed: " + error.message);
    }
    for (const session of sessions) {
      session.cwd = resolveMovedCwd(session.cwd, workspaces);
    }

    let runningAgents = [];
    try {
      runningAgents = (await agentRuntime.listAllAgents(workspaces)).agents;
    } catch (error) {
      orca.log("agents list for status failed: " + error.message);
    }

    await Promise.all(sessions.map(async session => {
      try {
        await readStoredSessionState(orca, session);
      } catch {
        session.unread = true;
      }
    }));
    applyRuntimeStatus(sessions, runningAgents, agentRuntime);

    return sortByUpdated(sessions)
      .filter(session => matchesStatus(session, query.status))
      .slice(0, query.limit);
  });

  orca.panels.handle("sessions.catalog", async input => {
    const query = parseListQuery(input);
    let sessions = await scanSessions(query.agent, query.scanLimit, query.cutoff);
    try {
      await mergeOrcaHistory(orca, sessions);
    } catch (error) {
      orca.log("catalog history merge failed: " + error.message);
    }
    let runningAgents = [];
    try {
      const workspaces = (await orca.host.call("workspace.list"))?.workspaces || [];
      runningAgents = (await agentRuntime.listAllAgents(workspaces)).agents;
      for (const session of sessions) {
        session.cwd = resolveMovedCwd(session.cwd, workspaces);
      }
    } catch (error) {
      orca.log("catalog runtime status failed: " + error.message);
    }
    await Promise.all(sessions.map(async session => {
      try {
        await readStoredSessionState(orca, session);
      } catch {
        session.unread = true;
      }
    }));
    applyRuntimeStatus(sessions, runningAgents, agentRuntime);
    return {
      available: true,
      sessions: sortByUpdated(sessions)
        .filter(session => matchesStatus(session, query.status))
        .slice(0, query.limit)
    };
  });

  orca.panels.handle("sessions.runtime", async () => {
    const inventory = await orca.host.call("workspace.list");
    const { agents, incomplete } = await agentRuntime.listAllAgents(inventory.workspaces);
    return {
      at: Date.now(),
      incomplete,
      agents: agents.map(agent => ({
        agent: agent.agent,
        sessionId: agent.sessionId || null,
        terminalId: agent.terminalId || null,
        workspaceId: agent.workspaceId,
        state: agentRuntime.resolveTerminalState(agent),
        title: agent.title || null
      }))
    };
  });

  orca.panels.handle("sessions.output", async input => {
    const terminals = Array.isArray(input?.terminals) ? input.terminals.slice(0, 40) : [];
    const outputs = await Promise.allSettled(terminals.map(async terminal => {
      if (!terminal?.terminalId) throw new Error("terminalId required");
      const result = await orca.host.call("terminal.read", {
        terminalId: terminal.terminalId,
        maxLines: Math.min(Math.max(Number(terminal.maxLines) || 80, 10), 200)
      });
      const content = summarizeTerminalOutput(result?.lines);
      return {
        id: terminal.id || null,
        agent: terminal.agent || null,
        terminalId: terminal.terminalId,
        ok: true,
        content,
        signature: terminalSignature(content)
      };
    }));
    return {
      at: Date.now(),
      outputs: outputs.map((result, index) => result.status === "fulfilled" ? result.value : {
        id: terminals[index]?.id || null,
        agent: terminals[index]?.agent || null,
        terminalId: terminals[index]?.terminalId || null,
        ok: false,
        error: result.reason?.message || "terminal read failed"
      })
    };
  });

  orca.panels.handle("sessions.current", input => agentRuntime.isCurrentSession(input));

  orca.panels.handle("sessions.setStatus", async input => {
    assertSessionRef(input);
    if (!input?.status) throw new Error("status required");
    const status = normalizeRuntimeStatus(input.status);
    const key = "status:" + input.agent + ":" + input.id;
    if (status === "working") await orca.storage.delete(key);
    else await orca.storage.set(key, status);
    return { ok: true, status };
  });

  orca.panels.handle("sessions.markRead", async input => {
    assertSessionRef(input);
    await orca.storage.set("read:" + input.agent + ":" + input.id, String(Date.now()));
    return { ok: true };
  });

  orca.panels.handle("sessions.focus", (input, context) =>
    agentRuntime.openSession(input, false, context)
  );
  orca.panels.handle("sessions.resume", (input, context) =>
    agentRuntime.openSession(input, input?.confirmed === true, context)
  );

  workerDisposables.push(orca.commands.register("rpi-sessions.refresh", async () => {
    orca.panels.post("sessions.refreshed", {});
    return "Refreshed";
  }));

  workerDisposables.push(orca.events.on("agent.status.changed", payload => {
    orca.panels.post("sessions.runtime", payload);
  }));

  workerDisposables.push(orca.events.on("workspace.changed", payload => {
    orca.panels.post("sessions.changed", payload);
  }));
}

export function deactivate() {
  for (const disposable of workerDisposables.splice(0)) {
    try {
      disposable.dispose();
    } catch {}
  }
  if (closeSessionWatcher) {
    closeSessionWatcher();
    closeSessionWatcher = null;
  }
}
