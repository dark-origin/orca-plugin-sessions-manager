import { createAgentRuntime } from "./src/agent-runtime.js";
import { scanCodexSessions, scanRpiSessions } from "./src/session-catalog.js";
import { normalizeRuntimeStatus } from "./src/status.js";
import { resolveMovedCwd } from "./src/workspace-paths.js";
import { watchSessionFiles } from "./src/session-watcher.js";

function parseListQuery(input) {
  const limit = Math.max(1, Number(input?.limit) || 10);
  const days = Number(input?.days) > 0 ? Number(input.days) : null;
  const status = input?.status || "all";
  return {
    limit,
    days,
    cutoff: days ? Date.now() - days * 86400000 : 0,
    agent: input?.agent || "all",
    status,
    scanLimit: status === "all" ? limit : Math.min(limit * 4, 1000)
  };
}

function sortByUpdated(sessions) {
  return sessions.sort((a, b) =>
    (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0)
  );
}

async function scanSessions(agent, limit, cutoff) {
  const sessions = [];
  if (agent !== "codex") sessions.push(...await scanRpiSessions(limit, cutoff));
  if (agent !== "rpi") sessions.push(...await scanCodexSessions(limit, cutoff));
  return sessions;
}

function matchesStatus(session, status) {
  return status === "all" || session.status === status;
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
  const readAt = Number(await orca.storage.get("read:" + keyPrefix)) || 0;
  const updatedAt = session.updatedAt || session.createdAt || 0;
  session.unread = updatedAt > readAt;
  session.terminalId = await orca.storage.get("term:" + keyPrefix) || null;
  const override = await orca.storage.get("status:" + keyPrefix);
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
    const runningAgent = agentsBySessionId.get(session.id) ||
      (session.terminalId && agentsByTerminalId.get(session.terminalId));
    if (runningAgent?.terminalId) session.terminalId = runningAgent.terminalId;
    if (runningAgent?.workspaceId && !session.workspaceId) {
      session.workspaceId = runningAgent.workspaceId;
    }
    session.status = agentRuntime.resolveTerminalState(runningAgent) || session.status || "done";
  }
}

function cleanTerminalLine(value) {
  return String(value || "")
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[?0-9;]*[A-Za-z]/g, "")
    .replace(/\x1b\][0-9];[^\x07]*(?:\x07|\x1b\\)?/g, "")
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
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
  watchSessionFiles(payload => {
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
      } catch (error) {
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
    await mergeOrcaHistory(orca, sessions);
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
      truncated: false,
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
    if (!input?.id || !input?.agent || !input?.status) {
      throw new Error("id, agent and status required");
    }
    const status = normalizeRuntimeStatus(input.status);
    await orca.storage.set("status:" + input.agent + ":" + input.id, status);
    return { ok: true, status };
  });

  orca.panels.handle("sessions.markRead", async input => {
    if (!input?.id || !input?.agent) throw new Error("id and agent required");
    await orca.storage.set("read:" + input.agent + ":" + input.id, String(Date.now()));
    return { ok: true };
  });

  orca.panels.handle("sessions.focus", (input, context) =>
    agentRuntime.openSession(input, false, context)
  );
  orca.panels.handle("sessions.resume", (input, context) =>
    agentRuntime.openSession(input, input?.confirmed === true, context)
  );

  orca.commands.register("rpi-sessions.refresh", async () => {
    orca.panels.post("sessions.refreshed", {});
    return "Refreshed";
  });

  orca.events.on("agent.status.changed", payload => {
    orca.panels.post("sessions.runtime", payload);
  });

  orca.events.on("workspace.changed", payload => {
    orca.panels.post("sessions.changed", payload);
  });
}
