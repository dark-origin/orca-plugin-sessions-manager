import { createAgentRuntime } from "./src/agent-runtime.js";
import { scanCodexSessions, scanRpiSessions } from "./src/session-catalog.js";
import { normalizeRuntimeStatus } from "./src/status.js";
import { resolveMovedCwd } from "./src/workspace-paths.js";
import { watchSessionFiles } from "./src/session-watcher.js";
import { createNotificationService } from "./src/notification-service.js";

const AGENT_FILTERS = new Set(["all", "codex", "rpi"]);
const SESSION_AGENTS = new Set(["codex", "rpi"]);
const MAX_LIMIT = 1000;
const BACKGROUND_NOTIFY_INTERVAL_MS = 10000;
const workerDisposables = [];
let closeSessionWatcher = null;
let notificationService = null;
let backgroundNotifyTimer = null;
let backgroundNotifyRunning = false;
let backgroundNotifyQueued = false;
let notificationScanTimer = null;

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
  return {
    limit,
    cutoff: days ? Date.now() - days * 86400000 : 0,
    agent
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
    if (historySession.updatedAt) {
      local.updatedAt = Math.max(local.updatedAt || 0, historySession.updatedAt);
    }
    if (historySession.messageCount != null) local.messageCount = historySession.messageCount;
  }
}

async function readStoredSessionState(orca, session) {
  const keyPrefix = session.agent + ":" + session.id;
  const [read, terminal, status] = await Promise.allSettled([
    orca.storage.get("read:" + keyPrefix),
    orca.storage.get("term:" + keyPrefix),
    orca.storage.get("status:" + keyPrefix)
  ]);
  const readValue = read.value;
  const legacyReadAt = Number.isFinite(Number(readValue)) ? Number(readValue) : 0;
  const legacyCount = legacyReadAt && session.lastReplyAt &&
    session.lastReplyAt <= legacyReadAt ? session.replyCount : 0;
  session.readReplyCount = Number.isSafeInteger(readValue?.replyCount)
    ? readValue.replyCount
    : legacyCount;
  if (read.status === "rejected") session.readReplyCount = null;
  const terminalValue = terminal.value;
  session.terminalId = typeof terminalValue === "string" && terminalValue ? terminalValue : null;
  const storedStatus = status.value ? normalizeRuntimeStatus(status.value) : null;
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
    session.unread = session.status === "done" && session.readReplyCount !== null &&
      session.replyCount > session.readReplyCount;
  }
}

function agentMatchesSession(agent, session) {
  return Boolean(agent && (agent.sessionId === session.id ||
    (!agent.sessionId && session.agent === "rpi")));
}

export default function activate(orca) {
  orca.log("RPI Sessions plugin activated");
  const agentRuntime = createAgentRuntime(orca);
  notificationService = createNotificationService(orca);
  closeSessionWatcher = watchSessionFiles(payload => {
    orca.panels.post("sessions.changed", payload);
    scheduleNotificationScan(600);
  }, 30000);

  orca.panels.handle("sessions.list", async input => {
    const query = parseListQuery(input);
    let sessions = [];
    try {
      sessions = await scanSessions(query.agent, query.limit, query.cutoff);
      orca.log("scan sessions: rpi=" +
        sessions.filter(session => session.agent === "rpi").length +
        " codex=" + sessions.filter(session => session.agent === "codex").length
      );
    } catch (error) {
      orca.log("session scan error: " + error.message);
      throw error;
    }

    let workspaces = [];
    let workspacesTruncated = false;
    try {
      const workspaceResult = await orca.host.call("workspace.list");
      workspaces = workspaceResult?.workspaces || [];
      workspacesTruncated = workspaceResult?.truncated === true;
    } catch (error) {
      orca.log("workspace list for cwd refresh failed: " + error.message);
    }
    for (const session of sessions) {
      session.cwd = resolveMovedCwd(session.cwd, workspaces);
    }

    let runningAgents = [];
    let runningAgentsIncomplete = false;
    try {
      const agentResult = await agentRuntime.listAllAgents(workspaces);
      runningAgents = agentResult.agents;
      runningAgentsIncomplete = agentResult.incomplete;
      await agentRuntime.syncRunningSessionMappings(runningAgents);
    } catch (error) {
      orca.log("agents list for status failed: " + error.message);
    }

    await Promise.all(sessions.map(session => readStoredSessionState(orca, session)));
    applyRuntimeStatus(sessions, runningAgents, agentRuntime);
    await agentRuntime.applyTerminalClosure(
      sessions,
      workspaces,
      runningAgents,
      workspacesTruncated,
      runningAgentsIncomplete
    );

    const sorted = sortByUpdated(sessions).slice(0, query.limit);
    return sorted;
  });

  orca.panels.handle("sessions.catalog", async input => {
    const query = parseListQuery(input);
    const sessions = await scanSessions(query.agent, query.limit, query.cutoff);
    try {
      await mergeOrcaHistory(orca, sessions);
    } catch (error) {
      orca.log("catalog history merge failed: " + error.message);
    }
    let workspaces = [];
    let workspacesTruncated = false;
    let runningAgents = [];
    let runningAgentsIncomplete = false;
    try {
      const workspaceResult = await orca.host.call("workspace.list");
      workspaces = workspaceResult?.workspaces || [];
      workspacesTruncated = workspaceResult?.truncated === true;
      const agentResult = await agentRuntime.listAllAgents(workspaces);
      runningAgents = agentResult.agents;
      runningAgentsIncomplete = agentResult.incomplete;
      await agentRuntime.syncRunningSessionMappings(runningAgents);
      for (const session of sessions) {
        session.cwd = resolveMovedCwd(session.cwd, workspaces);
      }
    } catch (error) {
      orca.log("catalog runtime status failed: " + error.message);
    }
    await Promise.all(sessions.map(session => readStoredSessionState(orca, session)));
    applyRuntimeStatus(sessions, runningAgents, agentRuntime);
    await agentRuntime.applyTerminalClosure(
      sessions,
      workspaces,
      runningAgents,
      workspacesTruncated,
      runningAgentsIncomplete
    );
    const sorted = sortByUpdated(sessions).slice(0, query.limit);
    return { available: true, sessions: sorted };
  });

  orca.panels.handle("notifications.get", () => notificationService.getSettings());
  orca.panels.handle("notifications.test", input => notificationService.testWebhook(input));

  orca.panels.handle("sessions.runtime", async () => {
    const inventory = await orca.host.call("workspace.list");
    const { agents, incomplete } = await agentRuntime.listAllAgents(inventory.workspaces);
    await agentRuntime.syncRunningSessionMappings(agents);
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

  orca.panels.handle("sessions.current", input => agentRuntime.isCurrentSession(input));
  orca.panels.handle("sessions.currentTerminal", async () => ({
    at: Date.now(),
    current: await agentRuntime.readCurrentTerminal()
  }));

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
    if (!Number.isSafeInteger(input.replyCount) || input.replyCount < 1) {
      throw new Error("无效的回复序号");
    }
    const key = "read:" + input.agent + ":" + input.id;
    const stored = await orca.storage.get(key);
    const previous = Number.isSafeInteger(stored?.replyCount) ? stored.replyCount : 0;
    const replyCount = Math.max(previous, input.replyCount);
    if (replyCount > previous) await orca.storage.set(key, { replyCount });
    return { ok: true, replyCount };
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

  function scheduleNotificationScan(delay) {
    if (notificationScanTimer) clearTimeout(notificationScanTimer);
    notificationScanTimer = setTimeout(() => {
      notificationScanTimer = null;
      scanNotificationSessions();
    }, Number(delay) || 500);
  }

  async function scanNotificationSessions() {
    const service = notificationService;
    if (!service) return;
    if (backgroundNotifyRunning) {
      backgroundNotifyQueued = true;
      return;
    }
    backgroundNotifyRunning = true;
    try {
      const sessions = await scanSessions("all", MAX_LIMIT, 0);
      let workspaces = [];
      let workspacesTruncated = false;
      let runningAgents = [];
      let runningAgentsIncomplete = false;
      try {
        const workspaceResult = await orca.host.call("workspace.list");
        workspaces = workspaceResult?.workspaces || [];
        workspacesTruncated = workspaceResult?.truncated === true;
        const agentResult = await agentRuntime.listAllAgents(workspaces);
        runningAgents = agentResult.agents;
        runningAgentsIncomplete = agentResult.incomplete;
        for (const session of sessions) {
          session.cwd = resolveMovedCwd(session.cwd, workspaces);
        }
      } catch (error) {
        orca.log("background notification runtime failed: " + error.message);
      }
      await Promise.all(sessions.map(session => readStoredSessionState(orca, session)));
      applyRuntimeStatus(sessions, runningAgents, agentRuntime);
      await agentRuntime.applyTerminalClosure(
        sessions,
        workspaces,
        runningAgents,
        workspacesTruncated,
        runningAgentsIncomplete
      );
      await service.scheduleCheck(sortByUpdated(sessions).slice(0, MAX_LIMIT));
    } catch (error) {
      orca.log("background notification scan failed: " + error.message);
    } finally {
      backgroundNotifyRunning = false;
      if (backgroundNotifyQueued) {
        backgroundNotifyQueued = false;
        scheduleNotificationScan(100);
      }
    }
  }

  async function syncStatusBar() {
    try {
      const settings = await notificationService.getSettings();
      const enabled = settings.enabled && (settings.volume > 0 || Boolean(settings.webhookUrl));
      await orca.host.call("statusBar.update", {
        id: "rpi-sessions-notify",
        tone: enabled ? "accent" : "neutral",
        tooltip: enabled ? "RPI Sessions 任务完成提醒已启用" : "RPI Sessions 任务完成提醒已关闭"
      });
    } catch (error) {
      orca.log("status bar update failed: " + error.message);
    }
  }

  orca.panels.handle("notifications.save", async input => {
    const saved = await notificationService.saveSettings(input);
    syncStatusBar();
    return saved;
  });

  syncStatusBar();
  scanNotificationSessions();
  backgroundNotifyTimer = setInterval(scanNotificationSessions, BACKGROUND_NOTIFY_INTERVAL_MS);

  workerDisposables.push(orca.events.on("agent.status.changed", payload => {
    orca.panels.post("sessions.runtime", payload);
    scheduleNotificationScan(400);
  }));

  workerDisposables.push(orca.events.on("workspace.changed", payload => {
    orca.panels.post("sessions.changed", payload);
    scheduleNotificationScan(600);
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
  if (notificationService) {
    notificationService.dispose();
    notificationService = null;
  }
  if (backgroundNotifyTimer) {
    clearInterval(backgroundNotifyTimer);
    backgroundNotifyTimer = null;
  }
  if (notificationScanTimer) {
    clearTimeout(notificationScanTimer);
    notificationScanTimer = null;
  }
  backgroundNotifyQueued = false;
}
