import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  norm,
  normalizeRuntimeStatus,
  statusFromTerminalTitle
} from "./status.js";
import { findRpiSessionFile } from "./session-catalog.js";
import {
  findActiveTerminalPane,
  isActiveTerminalPane,
  readTerminalLayout
} from "./workspace-paths.js";

function storageAgentKind(value) {
  const kind = String(value || "").toLowerCase();
  if (kind === "codex") return "codex";
  if (kind === "rpi" || kind === "pi") return "rpi";
  return null;
}

function rpiSessionIdFromTitle(title) {
  const value = String(title || "")
    .trim()
    .replace(/^[^\p{L}\p{N}]+/u, "");
  const match = /^rpi\s+([a-zA-Z0-9_-]{8,})(?:\s*\|.*)?$/i.exec(value);
  return match ? match[1] : null;
}

export function createAgentRuntime(orca) {
  const opening = new Map();
  const mappingCache = new Map();
  let mappingSyncSignature = "";
  let lastActiveTerminalId = null;

  async function listAllAgents(workspaces, report) {
    const inventory = Array.isArray(workspaces) ? workspaces : [];
    const results = await Promise.allSettled(inventory.map(async workspace => {
      const { agents } = await orca.host.call("agents.list", { workspaceId: workspace.id });
      return agents.map(agent => ({ ...agent, workspaceId: workspace.id }));
    }));
    if (report) {
      results.forEach((result, index) => {
        report("agents.list", {
          workspaceId: inventory[index].id,
          count: result.value?.length,
          error: result.reason?.message
        });
      });
    }
    return {
      agents: results.flatMap(result => result.status === "fulfilled" ? result.value : []),
      incomplete: results.some(result => result.status === "rejected")
    };
  }

  async function rememberTerminalMapping(agent, sessionId, terminalId) {
    const kind = storageAgentKind(agent);
    const id = typeof sessionId === "string" ? sessionId : "";
    const terminal = typeof terminalId === "string" ? terminalId : "";
    if (!kind || !id || !terminal) return false;
    const key = "term:" + kind + ":" + id;
    if (mappingCache.get(key) === terminal) return true;
    try {
      await orca.storage.set(key, terminal);
      mappingCache.set(key, terminal);
      return true;
    } catch (error) {
      orca.log("terminal mapping save failed: " + error.message);
      return false;
    }
  }

  async function forgetTerminalMapping(agent, sessionId) {
    const kind = storageAgentKind(agent);
    const id = typeof sessionId === "string" ? sessionId : "";
    if (!kind || !id) return false;
    const key = "term:" + kind + ":" + id;
    try {
      await orca.storage.delete(key);
      mappingCache.delete(key);
      return true;
    } catch (error) {
      orca.log("terminal mapping delete failed: " + error.message);
      return false;
    }
  }

  async function syncRunningSessionMappings(agents) {
    const inventory = Array.isArray(agents) ? agents : [];
    const liveByKey = new Map();
    for (const entry of inventory) {
      if (!entry?.terminalId) continue;
      const terminalId = String(entry.terminalId);
      const kind = storageAgentKind(entry.agent);
      if (kind && entry.sessionId) {
        const key = "term:" + kind + ":" + String(entry.sessionId);
        if (!liveByKey.has(key)) {
          liveByKey.set(key, { kind, sessionId: String(entry.sessionId), terminalId });
        }
        continue;
      }
      const rpiId = rpiSessionIdFromTitle(entry.title);
      if (rpiId) {
        const key = "term:rpi:" + rpiId;
        if (!liveByKey.has(key)) {
          liveByKey.set(key, { kind: "rpi", sessionId: rpiId, terminalId });
        }
      }
    }

    const pairs = [...liveByKey.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, pair]) => ({ key, ...pair }));
    const signature = pairs.map(pair => pair.key + "=" + pair.terminalId).join("|");
    if (signature === mappingSyncSignature) return;

    const owners = new Map();
    for (const pair of pairs) {
      if (!owners.has(pair.terminalId)) owners.set(pair.terminalId, pair.key);
    }

    let keys = [];
    if (typeof orca.storage.keys === "function") {
      try {
        const result = await orca.storage.keys();
        keys = Array.isArray(result?.keys) ? result.keys : (Array.isArray(result) ? result : []);
      } catch (error) {
        orca.log("terminal mapping key scan failed: " + error.message);
      }
    }
    const staleKeys = keys.filter(key =>
      typeof key === "string" && key.startsWith("term:") && !liveByKey.has(key)
    );
    if (staleKeys.length) {
      const stored = await Promise.allSettled(staleKeys.map(key => orca.storage.get(key)));
      for (let index = 0; index < staleKeys.length; index++) {
        if (stored[index].status !== "fulfilled") continue;
        const terminalId = typeof stored[index].value === "string" ? stored[index].value : "";
        if (!terminalId) continue;
        const ownerKey = owners.get(terminalId);
        if (!ownerKey || ownerKey === staleKeys[index]) continue;
        try {
          await orca.storage.delete(staleKeys[index]);
          mappingCache.delete(staleKeys[index]);
        } catch (error) {
          orca.log("stale terminal mapping delete failed: " + error.message);
        }
      }
    }

    for (const pair of pairs) {
      await rememberTerminalMapping(pair.kind, pair.sessionId, pair.terminalId);
    }
    mappingSyncSignature = signature;
  }

  async function readOpenTerminals(workspaces) {
    if (typeof orca.host.has === "function" && !orca.host.has("terminal.list")) {
      return { terminals: [], complete: false };
    }
    if (!Array.isArray(workspaces) || !workspaces.length) {
      return { terminals: [], complete: false };
    }
    const results = await Promise.allSettled(workspaces.map(workspace =>
      orca.host.call("terminal.list", { workspaceId: workspace.id })
    ));
    const terminals = [];
    let complete = true;
    results.forEach((result, index) => {
      if (result.status === "rejected") {
        complete = false;
        orca.log("terminal.list closure check failed: " + workspaces[index].id + ": " +
          (result.reason?.message || result.reason));
        return;
      }
      if (result.value?.truncated || !Array.isArray(result.value?.terminals)) {
        complete = false;
        return;
      }
      for (const terminal of result.value.terminals) {
        const id = terminal?.id || terminal?.handle;
        if (!id) continue;
        const terminalId = String(id);
        terminals.push({
          ...terminal,
          id: terminalId,
          terminalId,
          workspaceId: workspaces[index].id,
          workspace: workspaces[index]
        });
      }
    });
    return { terminals, complete };
  }

  async function applyTerminalClosure(
    sessions,
    workspaces,
    runningAgents,
    workspaceTruncated,
    agentListIncomplete
  ) {
    for (const session of sessions) session.terminalClosed = false;
    if (workspaceTruncated || agentListIncomplete || !sessions.length) return;
    const open = await readOpenTerminals(workspaces);
    if (!open.complete) return;
    for (const session of sessions) {
      const matched = matchSessionTerminal(session, runningAgents, open.terminals);
      let terminalFound;
      if (session.agent === "rpi") {
        terminalFound = matched.liveTerminals.length > 0 || Boolean(matched.rpiTerminal);
        if (matched.rpiTerminal) {
          await rememberTerminalMapping(session.agent, session.id, matched.rpiTerminal.id);
        } else if (session.terminalId) {
          await forgetTerminalMapping(session.agent, session.id);
          session.terminalId = null;
        }
      } else {
        terminalFound = matched.liveTerminals.length > 0 ||
          matched.knownTerminals.length > 0 ||
          matched.titleMatches.length > 0;
      }
      session.terminalClosed = !terminalFound;
    }
  }

  function resolveTerminalState(agent) {
    if (!agent) return null;
    return statusFromTerminalTitle(agent?.title) ||
      normalizeRuntimeStatus(agent?.mainAgent?.outcome || agent?.mainAgent?.state || agent?.state || agent?.status);
  }

  function pathContains(parent, child) {
    if (!parent || !child) return false;
    const prefix = parent.endsWith("/") ? parent : parent + "/";
    return child === parent || child.startsWith(prefix);
  }

  function normalizeTitle(value) {
    return String(value || "")
      .replace(/^(?:[\s⠀-⣿⏳⌛✻✳⚠❓❔])+/, "")
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase();
  }

  function matchTitle(terminalTitle, sessionTitle) {
    const terminal = normalizeTitle(terminalTitle);
    const session = normalizeTitle(sessionTitle);
    if (!terminal || !session) return null;
    if (terminal === session) return "exact";
    if (terminal.length >= 8 && session.startsWith(terminal)) return "terminal-title-prefix";
    if (session.length >= 8 && terminal.startsWith(session)) return "session-title-prefix";
    return null;
  }

  function terminalAttachedToOtherSession(terminal, session, agents) {
    const terminalId = String(terminal?.id || "");
    const attached = agents.find(agent =>
      String(agent?.terminalId || "") === terminalId && agent?.sessionId
    );
    return Boolean(attached && attached.sessionId !== session.id);
  }

  function matchSessionTerminal(session, agents, terminals, storedTerminalId) {
    const agentList = Array.isArray(agents) ? agents : [];
    const terminalList = Array.isArray(terminals) ? terminals : [];
    const sessionIdAgents = agentList.filter(agent => agent?.sessionId === session.id);
    const sessionAgents = [...sessionIdAgents];
    if (session.terminalId) {
      const terminalId = String(session.terminalId);
      for (const agent of agentList) {
        if (agent?.sessionId || String(agent?.terminalId || "") !== terminalId) continue;
        if (!sessionAgents.includes(agent)) sessionAgents.push(agent);
      }
    }

    const liveById = new Map();
    for (const agent of sessionAgents) {
      const terminalId = agent?.terminalId ? String(agent.terminalId) : "";
      if (terminalId && !liveById.has(terminalId)) liveById.set(terminalId, agent);
    }
    const terminalById = new Map(terminalList.map(terminal => [String(terminal.id), terminal]));
    const liveTerminals = [...liveById.keys()]
      .map(terminalId => terminalById.get(terminalId))
      .filter(Boolean);
    const knownIds = new Set(
      [session.terminalId, storedTerminalId].filter(Boolean).map(String)
    );
    const knownTerminals = terminalList.filter(terminal =>
      knownIds.has(String(terminal.id)) &&
      !terminalAttachedToOtherSession(terminal, session, agentList)
    );
    const titleMatches = session.title ? terminalList
      .map(terminal => ({ terminal, level: matchTitle(terminal.title, session.title) }))
      .filter(item => item.level &&
        !terminalAttachedToOtherSession(item.terminal, session, agentList)) : [];

    let rpiTerminal = null;
    if (session.agent === "rpi") {
      const shortId = String(session.id || "").slice(0, 8);
      const rpiMatches = terminalList
        .map(terminal => ({ terminal, titleId: rpiSessionIdFromTitle(terminal.title) }))
        .filter(item => item.titleId &&
          !terminalAttachedToOtherSession(item.terminal, session, agentList));
      rpiTerminal = rpiMatches.find(item => item.titleId === session.id)?.terminal ||
        rpiMatches.find(item => shortId && item.titleId === shortId &&
          knownIds.has(String(item.terminal.id)))?.terminal ||
        null;
      return {
        sessionIdAgents,
        sessionAgents,
        liveById,
        liveTerminals,
        knownIds: [...knownIds],
        knownTerminals,
        titleMatches,
        rpiTerminal,
        rpiTerminals: rpiTerminal ? [rpiTerminal] : []
      };
    }

    return {
      sessionIdAgents,
      sessionAgents,
      liveById,
      liveTerminals,
      knownIds: [...knownIds],
      knownTerminals,
      titleMatches,
      rpiTerminal,
      rpiTerminals: []
    };
  }

  async function isCurrentSession(input) {
    if (!input || typeof input.id !== "string" || !input.id ||
        !["codex", "rpi"].includes(input.agent)) {
      throw new Error("Invalid session");
    }
    const context = await orca.host.call("workspace.readContext");
    if (!context?.workspaceId || !context.terminals?.length) {
      return { current: false, reason: "no-workspace" };
    }
    if (input?.workspaceId && context.workspaceId !== input.workspaceId) {
      return { current: false, reason: "different-workspace" };
    }
    const { agents } = await listAllAgents([{ id: context.workspaceId }]);
    const matched = matchSessionTerminal(input, agents, context.terminals);
    const knownTerminalMatches = matched.knownTerminals;
    const titleMatches = matched.titleMatches.map(item => item.terminal);
    if (!matched.sessionAgents.length && !knownTerminalMatches.length &&
        !titleMatches.length && !matched.rpiTerminal) {
      return { current: false, reason: "not-current-session" };
    }
    const terminalId = matched.sessionAgents.find(agent => agent.terminalId)?.terminalId ||
      knownTerminalMatches[0]?.id || matched.rpiTerminal?.id ||
      titleMatches[0]?.id || input?.terminalId || null;
    if (!terminalId || !context.terminals.some(term => term.id === terminalId)) {
      return { current: false, reason: "terminal-not-visible" };
    }
    const layout = await readTerminalLayout(context.workspaceId, () => {});
    const active = isActiveTerminalPane(layout, terminalId) ||
      (!layout && context.terminals.length === 1);
    return {
      current: active,
      terminalId,
      workspaceId: context.workspaceId,
      agentMatches: matched.sessionAgents.length,
      titleMatches: titleMatches.length
    };
  }

  async function readCurrentTerminal() {
    let context = null;
    try {
      context = await orca.host.call("workspace.readContext");
    } catch (error) {
      orca.log("current terminal context failed: " + error.message);
      return null;
    }
    if (!context?.workspaceId) return null;
    if (!Array.isArray(context.terminals) || !context.terminals.length) {
      return {
        workspaceId: context.workspaceId,
        terminalId: null,
        title: null,
        sessionId: null,
        agent: null
      };
    }

    const layout = await readTerminalLayout(context.workspaceId, () => {});
    const activePane = findActiveTerminalPane(layout);
    let terminalId = activePane?.handle ||
      (context.terminals.length === 1 ? context.terminals[0].id : null);
    if (!terminalId && !layout && lastActiveTerminalId &&
        context.terminals.some(term => term.id === lastActiveTerminalId)) {
      terminalId = lastActiveTerminalId;
    }
    if (!terminalId) {
      return {
        workspaceId: context.workspaceId,
        terminalId: null,
        title: null,
        sessionId: null,
        agent: null
      };
    }
    lastActiveTerminalId = terminalId;

    let agents = [];
    try {
      const result = await orca.host.call("agents.list", { workspaceId: context.workspaceId });
      agents = Array.isArray(result?.agents) ? result.agents : [];
    } catch (error) {
      orca.log("current terminal agents.list failed: " + error.message);
    }
    const attached = agents.find(agent => agent?.terminalId === terminalId) || null;
    const title = activePane?.title ||
      context.terminals.find(term => term.id === terminalId)?.title ||
      attached?.title ||
      null;
    let agentKind = storageAgentKind(attached?.agent);
    let sessionId = typeof attached?.sessionId === "string" && attached.sessionId
      ? attached.sessionId
      : null;
    if (!agentKind || !sessionId) {
      const rpiId = rpiSessionIdFromTitle(title);
      if (rpiId) {
        agentKind = agentKind || "rpi";
        sessionId = sessionId || rpiId;
      }
    }
    if (agentKind && sessionId) {
      try {
        await rememberTerminalMapping(agentKind, sessionId, terminalId);
      } catch (error) {
        orca.log("current terminal mapping save failed: " + error.message);
      }
    }
    return {
      workspaceId: context.workspaceId,
      terminalId,
      title,
      sessionId: agentKind ? sessionId : null,
      agent: agentKind
    };
  }

  async function locateSession(input, report) {
    const inventory = await orca.host.call("workspace.list");
    const workspaces = inventory.workspaces;
    report("workspace.list", { count: workspaces.length, truncated: inventory.truncated });
    const { agents, incomplete } = await listAllAgents(workspaces, report);
    const storedTerminalId = await orca.storage.get("term:" + input.agent + ":" + input.id);
    const open = await readOpenTerminals(workspaces);
    report("终端列表", { count: open.terminals.length, complete: open.complete });
    const matched = matchSessionTerminal(input, agents, open.terminals, storedTerminalId);
    const liveAgents = [...matched.liveById.values()];
    const live = input.selectedTerminalId
      ? matched.liveById.get(String(input.selectedTerminalId)) || null
      : liveAgents.length === 1 ? liveAgents[0] : null;
    report("按 sessionId 匹配", {
      candidates: matched.sessionIdAgents.map(agent => ({
        workspaceId: agent.workspaceId,
        terminalId: agent.terminalId,
        state: resolveTerminalState(agent),
        agent: agent.agent
      })),
      selected: live?.terminalId || null
    });
    if (live) {
      await rememberTerminalMapping(input.agent, input.id, live.terminalId);
      return { ...live, workspace: workspaces.find(workspace => workspace.id === live.workspaceId) };
    }
    if (input.selectedTerminalId) {
      throw new Error("所选终端已失去会话关联，请重新选择。");
    }
    if (matched.knownIds.length && input.agent !== "rpi") {
      report("按已知终端 ID 匹配", {
        known: matched.knownIds,
        found: matched.knownTerminals.map(terminal => ({
          workspaceId: terminal.workspaceId,
          terminalId: terminal.id,
          title: terminal.title
        })),
        conflicting: matched.knownIds.length - matched.knownTerminals.length
      });
      if (matched.knownTerminals.length === 1) {
        await rememberTerminalMapping(input.agent, input.id, matched.knownTerminals[0].id);
        return { ...matched.knownTerminals[0], agent: input.agent };
      }
    }
    if (liveAgents.length > 1) {
      report("同一会话匹配多个终端，等待选择");
      return {
        choices: liveAgents.map(({ terminalId, workspaceId, title, state }) => ({
          terminalId,
          workspace: workspaces.find(workspace => workspace.id === workspaceId)?.name || workspaceId,
          title: title || "",
          state: statusFromTerminalTitle(title) || state || ""
        }))
      };
    }
    if (matched.knownTerminals.length > 1) {
      report("已知终端 ID 匹配多个终端，等待选择");
      return {
        choices: matched.knownTerminals.map(terminal => ({
          terminalId: terminal.id,
          workspace: terminal.workspace?.name || terminal.workspaceId,
          title: terminal.title || "",
          state: ""
        }))
      };
    }
    if (matched.sessionIdAgents.length) return { running: true };
    if (inventory.truncated || !workspaces.length || incomplete) {
      throw new Error("工作区查询不完整，请稍后重试。");
    }

    if (input.agent !== "rpi" && matched.titleMatches.length === 1) {
      const { terminal, level } = matched.titleMatches[0];
      await rememberTerminalMapping(input.agent, input.id, terminal.id);
      report("按终端标题匹配", {
        terminalId: terminal.id,
        title: terminal.title,
        sessionTitle: input.title,
        level
      });
      return terminal;
    }
    if (input.agent !== "rpi" && matched.titleMatches.length > 1) {
      report("标题匹配多个终端，等待选择", {
        title: input.title,
        candidates: matched.titleMatches.map(item => ({
          terminalId: item.terminal.id,
          workspaceId: item.terminal.workspaceId,
          title: item.terminal.title,
          level: item.level
        }))
      });
      return {
        choices: matched.titleMatches.map(({ terminal, level }) => ({
          terminalId: terminal.id,
          workspace: terminal.workspace?.name || terminal.workspaceId,
          title: terminal.title || "",
          state: level
        }))
      };
    }

    if (input.agent === "rpi") {
      report("RPI 缓存映射", { terminalId: storedTerminalId });
      if (matched.rpiTerminal) {
        await rememberTerminalMapping("rpi", input.id, matched.rpiTerminal.id);
        report("RPI 终端标题匹配", {
          terminalId: matched.rpiTerminal.id,
          cached: matched.rpiTerminal.id === storedTerminalId
        });
        return { ...matched.rpiTerminal, agent: "rpi" };
      }
    }

    const history = await orca.host.call("agent.listSessions", { limit: 200 });
    report("agent.listSessions", {
      count: history.sessions.length,
      truncated: history.truncated,
      matches: history.sessions.filter(session => session.sessionId === input.id)
        .map(session => ({ running: session.running, workspaceId: session.workspaceId }))
    });
    if (history.sessions.some(session => session.sessionId === input.id && session.running)) {
      return { running: true };
    }
    if (!open.complete) throw new Error("终端列表不完整，请稍后重试。");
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
    report("聚焦前 workspace.readContext", {
      workspaceId: context?.workspaceId,
      terminalIds: context?.terminals?.map(term => term.id),
      target: terminalId
    });
    let layout = null;
    let layoutLoaded = false;
    const loadLayout = async () => {
      if (!layoutLoaded) {
        layout = await readTerminalLayout(workspaceId, report, target.workspace?.path);
        layoutLoaded = true;
      }
      return layout;
    };
    if (context?.workspaceId === workspaceId) {
      const currentLayout = await loadLayout();
      const active = isActiveTerminalPane(currentLayout, terminalId) ||
        (!currentLayout && isOnlyVisibleTarget(context));
      report("当前终端状态", {
        workspaceId,
        target: terminalId,
        active,
        layoutFound: Boolean(currentLayout),
        onlyVisibleTarget: isOnlyVisibleTarget(context)
      });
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
        const switchedLayout = await loadLayout();
        if (isActiveTerminalPane(switchedLayout, terminalId) ||
          (!switchedLayout && isOnlyVisibleTarget(context))) {
          report("工作区切换后目标已是当前终端，无需重复聚焦");
          return { ok: true, terminalId, existing: true, alreadyFocused: true };
        }
        if (switchedLayout) {
          report("工作区切换后目标未激活，聚焦目标终端");
        } else {
          report("跳过 terminal.focus", {
            terminalId,
            state: terminalState,
            reason: "workspace.open may already activate a Windows Codex TUI; visual layout unavailable"
          });
          return { ok: true, terminalId, existing: true, focusDeferred: true, state: terminalState };
        }
      }
    } else {
      report("已在工作区「" + workspaceName + "」，无需切换");
    }
    if (target.agent === "codex" && (terminalState === "working" || terminalState === "waiting")) {
      const stateLayout = await loadLayout();
      if (!stateLayout) {
        report("跳过 terminal.focus", {
          terminalId,
          state: terminalState,
          reason: "visual layout unavailable; Windows Codex TUI focus reporting can exit the active session"
        });
        return { ok: true, terminalId, existing: true, focusDeferred: true, state: terminalState };
      }
      if (isActiveTerminalPane(stateLayout, terminalId)) {
        report("目标已是当前终端，无需聚焦");
        return { ok: true, terminalId, existing: true, alreadyFocused: true };
      }
      report("布局确认目标未激活，聚焦目标终端", { terminalId, state: terminalState });
    }
    const preFocusLayout = await loadLayout();
    if (isActiveTerminalPane(preFocusLayout, terminalId) ||
      (!preFocusLayout && isOnlyVisibleTarget(context))) {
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

  async function startSession(input, report) {
    if (input.agent === "codex") {
      const ws = await orca.host.call("workspace.list");
      let workspaceId = input.workspaceId;
      if (!workspaceId) {
        const normalizedCwd = norm(input.cwd);
        for (const workspace of ws.workspaces) {
          const workspacePath = norm(workspace.path);
          if (normalizedCwd && workspacePath &&
            (pathContains(workspacePath, normalizedCwd) || pathContains(normalizedCwd, workspacePath))) {
            workspaceId = workspace.id;
            orca.log("codex matched workspace: " + workspaceId + " path=" + workspace.path);
            break;
          }
        }
      }
      if (!workspaceId) {
        try {
          const context = await orca.host.call("workspace.readContext");
          workspaceId = context?.workspaceId || context?.workspace?.id;
        } catch (error) {
          orca.log("codex workspace.readContext failed: " + error.message);
        }
      }
      if (!workspaceId) throw new Error("No workspace available");
      report("调用 agent.resume", { workspaceId, sessionId: input.id });
      const result = await orca.host.call("agent.resume", {
        workspaceId,
        agent: "codex",
        sessionId: input.id
      });
      if (!result?.terminalId) throw new Error("Orca 未返回恢复终端");
      orca.log("codex resume: started=" + result.started + " term=" + result.terminalId);
      report("agent.resume 返回", { started: result.started, terminalId: result.terminalId });
      await rememberTerminalMapping(input.agent, input.id, result.terminalId);
      let resumedAgent = null;
      try {
        const { agents } = await orca.host.call("agents.list", { workspaceId });
        resumedAgent = agents.find(agent =>
          agent.terminalId === result.terminalId || agent.sessionId === input.id
        ) || null;
      } catch (error) {
        orca.log("codex resumed agent lookup failed: " + error.message);
      }
      const focus = await focusSession({
        agent: "codex",
        workspaceId,
        terminalId: result.terminalId,
        title: resumedAgent?.title,
        state: resumedAgent?.state || "working",
        workspace: ws.workspaces.find(workspace => workspace.id === workspaceId)
      }, report);
      return { ...focus, started: result.started };
    }

    if (input.agent === "rpi") {
      if (!/^[a-zA-Z0-9_-]+$/.test(input.id)) throw new Error("Invalid RPI session id");
      const titleMatch = "rpi " + input.id;
      const sessionFile = findRpiSessionFile(input.id);
      if (!sessionFile) throw new Error("Session file not found: " + input.id);
      const header = sessionFile.header;
      const cwd = input.cwd && fs.existsSync(input.cwd) ? input.cwd : header.cwd;
      orca.log("rpi new terminal: cwd=" + cwd);

      const ws = await orca.host.call("workspace.list");
      let workspaceId = input.workspaceId;
      if (!workspaceId) {
        const normalizedCwd = norm(cwd);
        for (const workspace of ws.workspaces) {
          const workspacePath = norm(workspace.path);
          if (normalizedCwd && workspacePath &&
            (pathContains(workspacePath, normalizedCwd) || pathContains(normalizedCwd, workspacePath))) {
            workspaceId = workspace.id;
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
      const command = "rpi --session-dir \"" + sessionDir + "\" --session " + input.id;
      orca.log("creating terminal: ws=" + workspaceId + " cmd=" + command);
      report("调用 terminal.create 执行 RPI 恢复", { workspaceId, sessionId: input.id });
      const result = await orca.host.call("terminal.create", {
        workspaceId,
        title: titleMatch,
        command
      });
      if (!result?.terminalId) throw new Error("Orca 未返回新建终端");
      orca.log("terminal created: " + result.terminalId);
      report("terminal.create 返回", { terminalId: result.terminalId });
      await rememberTerminalMapping(input.agent, input.id, result.terminalId);
      await focusSession({
        agent: "rpi",
        workspaceId,
        terminalId: result.terminalId,
        title: titleMatch,
        workspace: ws.workspaces.find(workspace => workspace.id === workspaceId)
      }, report);
      return { ok: true, terminalId: result.terminalId, existing: false };
    }

    throw new Error("Unknown agent: " + input.agent);
  }

  function openSession(input, allowStart, context) {
    if (!input || typeof input.id !== "string" || !input.id ||
        !["codex", "rpi"].includes(input.agent)) {
      throw new Error("Invalid session");
    }
    const key = input.agent + ":" + input.id;
    const traceId = input.traceId || Date.now().toString(36);
    const start = Date.now();
    const report = (step, details) => {
      const message = "[" + traceId + " +" + (Date.now() - start) + "ms] " + step +
        (details ? " " + JSON.stringify(details) : "");
      orca.log(message);
      orca.panels.post("sessions.progress", { message }, { panel: context.panel.id });
    };
    report("收到打开请求", {
      sessionId: input.id,
      agent: input.agent,
      allowStart,
      panel: context.panel.id
    });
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
    }).then(async result => {
      if (result?.ok && result.terminalId) {
        try {
          await rememberTerminalMapping(input.agent, input.id, result.terminalId);
        } catch (error) {
          report("终端映射保存失败", { error: error.message });
        }
      }
      report("请求完成", result);
      return result;
    }, error => {
      report("请求失败", { code: error.code, message: error.message });
      throw error;
    }).finally(() => opening.delete(key));
    opening.set(key, operation);
    return operation;
  }

  return {
    listAllAgents,
    resolveTerminalState,
    isCurrentSession,
    readCurrentTerminal,
    syncRunningSessionMappings,
    applyTerminalClosure,
    openSession
  };
}
