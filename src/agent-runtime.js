import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import {
  norm,
  normalizeRuntimeStatus,
  statusFromTerminalTitle
} from "./status.js";
import { findRpiSessionFile } from "./session-catalog.js";
import { isActiveTerminalPane, readTerminalLayout } from "./workspace-paths.js";

export function createAgentRuntime(orca) {
  const opening = new Map();

  async function listAllAgents(workspaces, report) {
    const results = await Promise.allSettled(workspaces.map(async workspace => {
      const { agents } = await orca.host.call("agents.list", { workspaceId: workspace.id });
      return agents.map(agent => ({ ...agent, workspaceId: workspace.id }));
    }));
    if (report) {
      results.forEach((result, index) => {
        report("agents.list", {
          workspaceId: workspaces[index].id,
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

  function resolveTerminalState(agent) {
    return statusFromTerminalTitle(agent?.title) ||
      normalizeRuntimeStatus(agent?.mainAgent?.outcome || agent?.mainAgent?.state || agent?.state || agent?.status);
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

  async function isCurrentSession(input) {
    const context = await orca.host.call("workspace.readContext");
    if (!context?.workspaceId || !context.terminals?.length) {
      return { current: false, reason: "no-workspace" };
    }
    if (input?.workspaceId && context.workspaceId !== input.workspaceId) {
      return { current: false, reason: "different-workspace" };
    }
    const { agents } = await listAllAgents([{ id: context.workspaceId }]);
    const sessionAgents = agents.filter(agent =>
      agent.sessionId === input?.id ||
      (input?.terminalId && agent.terminalId === input.terminalId)
    );
    const knownTerminalMatches = input?.terminalId ?
      context.terminals.filter(term => {
        if (term.id !== input.terminalId) return false;
        const attached = agents.find(agent =>
          agent.terminalId === term.id && agent.sessionId
        );
        return !attached || attached.sessionId === input.id;
      }) : [];
    const titleMatches = context.terminals
      .map(term => ({ term, level: matchTitle(term.title, input?.title) }))
      .filter(item => {
        if (!item.level) return false;
        const attached = agents.find(agent =>
          agent.terminalId === item.term.id && agent.sessionId
        );
        return !attached || attached.sessionId === input.id;
      })
      .map(item => item.term);
    if (!sessionAgents.length && !knownTerminalMatches.length && !titleMatches.length) {
      return { current: false, reason: "not-current-session" };
    }
    const terminalId = sessionAgents.find(agent => agent.terminalId)?.terminalId ||
      knownTerminalMatches[0]?.id || titleMatches[0]?.id || input?.terminalId || null;
    if (!terminalId || !context.terminals.some(term => term.id === terminalId)) {
      return { current: false, reason: "terminal-not-visible" };
    }
    const layout = await readTerminalLayout(context.workspaceId, () => {});
    const active = isActiveTerminalPane(layout, terminalId) ||
      context.terminals.length === 1;
    return {
      current: active,
      terminalId,
      workspaceId: context.workspaceId,
      agentMatches: sessionAgents.length,
      titleMatches: titleMatches.length
    };
  }

  async function locateSession(input, report) {
    const inventory = await orca.host.call("workspace.list");
    const workspaces = inventory.workspaces;
    report("workspace.list", { count: workspaces.length, truncated: inventory.truncated });
    const { agents, incomplete } = await listAllAgents(workspaces, report);
    const matches = agents.filter(agent => agent.sessionId === input.id);
    const terminals = new Map(
      matches.filter(agent => agent.terminalId).map(agent => [agent.terminalId, agent])
    );
    const live = input.selectedTerminalId ? terminals.get(input.selectedTerminalId) :
      terminals.size === 1 ? terminals.values().next().value : null;
    report("按 sessionId 匹配", {
      candidates: matches.map(agent => ({
        workspaceId: agent.workspaceId,
        terminalId: agent.terminalId,
        state: resolveTerminalState(agent),
        agent: agent.agent
      })),
      selected: live?.terminalId || null
    });
    if (live) {
      return { ...live, workspace: workspaces.find(workspace => workspace.id === live.workspaceId) };
    }
    if (input.selectedTerminalId) {
      throw new Error("所选终端已失去会话关联，请重新选择。");
    }
    const storedTerminalId = await orca.storage.get("term:" + input.agent + ":" + input.id);
    const knownTerminalIds = [...new Set(
      [input.terminalId, storedTerminalId].filter(Boolean).map(String)
    )];
    const terminalLists = await Promise.all(workspaces.map(workspace =>
      orca.host.call("terminal.list", { workspaceId: workspace.id })
    ));
    const openTerminals = terminalLists.flatMap((list, index) =>
      list.terminals.map(terminal => ({
        ...terminal,
        agent: input.agent,
        workspaceId: workspaces[index].id,
        workspace: workspaces[index]
      }))
    );
    if (knownTerminalIds.length) {
      const knownTerminals = [];
      for (const terminal of openTerminals) {
        if (!knownTerminalIds.includes(String(terminal.id))) continue;
        const attached = agents.find(agent =>
          agent.terminalId === terminal.id && agent.sessionId
        );
        if (attached && attached.sessionId !== input.id) continue;
        knownTerminals.push(terminal);
      }
      report("按已知终端 ID 匹配", {
        known: knownTerminalIds,
        found: knownTerminals.map(terminal => ({
          workspaceId: terminal.workspaceId,
          terminalId: terminal.id,
          title: terminal.title
        })),
        conflicting: knownTerminalIds.length - knownTerminals.length
      });
      if (knownTerminals.length === 1) return knownTerminals[0];
    }
    if (terminals.size > 1) {
      report("同一会话匹配多个终端，等待选择");
      return {
        choices: Array.from(terminals.values(), ({ terminalId, workspaceId, title, state }) => ({
          terminalId,
          workspace: workspaces.find(workspace => workspace.id === workspaceId)?.name || workspaceId,
          title: title || "",
          state: statusFromTerminalTitle(title) || state || ""
        }))
      };
    }
    if (matches.length) return { running: true };
    if (inventory.truncated || !workspaces.length || incomplete) {
      throw new Error("工作区查询不完整，请稍后重试。");
    }

    const titleMatches = input.title ? openTerminals
      .map(terminal => ({ terminal, level: matchTitle(terminal.title, input.title) }))
      .filter(item => item.level)
      .filter(item => {
        const attached = agents.find(agent =>
          agent.terminalId === item.terminal.id && agent.sessionId
        );
        return !attached || attached.sessionId === input.id;
      }) : [];
    if (titleMatches.length === 1) {
      const terminal = titleMatches[0].terminal;
      report("按终端标题匹配", {
        terminalId: terminal.id,
        title: terminal.title,
        sessionTitle: input.title,
        level: titleMatches[0].level
      });
      return terminal;
    }
    if (titleMatches.length > 1) {
      report("标题匹配多个终端，等待选择", {
        title: input.title,
        candidates: titleMatches.map(item => ({
          terminalId: item.terminal.id,
          workspaceId: item.terminal.workspaceId,
          title: item.terminal.title,
          level: item.level
        }))
      });
      return {
        choices: titleMatches.map(({ terminal, level }) => ({
          terminalId: terminal.id,
          workspace: terminal.workspace?.name || terminal.workspaceId,
          title: terminal.title || "",
          state: level
        }))
      };
    }

    if (input.agent === "rpi") {
      const stored = await orca.storage.get("term:rpi:" + input.id);
      report("RPI 缓存映射", { terminalId: stored });
      const lists = await Promise.all(workspaces.map(workspace =>
        orca.host.call("terminal.list", { workspaceId: workspace.id })
      ));
      for (const [index, list] of lists.entries()) {
        report("terminal.list", {
          workspaceId: workspaces[index].id,
          count: list.terminals.length,
          truncated: list.truncated
        });
        const terminal = list.terminals.find(term =>
          term.title === "rpi " + input.id ||
          (term.id === stored && term.title === "rpi " + input.id.slice(0, 8))
        );
        if (terminal && !agents.some(agent => agent.terminalId === terminal.id && agent.sessionId)) {
          report("RPI 终端标题匹配", { terminalId: terminal.id, cached: terminal.id === stored });
          return {
            terminalId: terminal.id,
            title: terminal.title,
            workspaceId: workspaces[index].id,
            workspace: workspaces[index]
          };
        }
      }
      if (lists.some(list => list.truncated)) throw new Error("终端列表不完整，请稍后重试。");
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
    if (context?.workspaceId === workspaceId) {
      const layout = await readTerminalLayout(workspaceId, report);
      const active = isActiveTerminalPane(layout, terminalId) || isOnlyVisibleTarget(context);
      report("当前终端状态", {
        workspaceId,
        target: terminalId,
        active,
        layoutFound: Boolean(layout),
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
        const layout = await readTerminalLayout(workspaceId, report);
        if (isActiveTerminalPane(layout, terminalId) || isOnlyVisibleTarget(context)) {
          report("工作区切换后目标已是当前终端，无需重复聚焦");
          return { ok: true, terminalId, existing: true, alreadyFocused: true };
        }
        if (layout) {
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
      const layout = await readTerminalLayout(workspaceId, report);
      if (!layout) {
        report("跳过 terminal.focus", {
          terminalId,
          state: terminalState,
          reason: "visual layout unavailable; Windows Codex TUI focus reporting can exit the active session"
        });
        return { ok: true, terminalId, existing: true, focusDeferred: true, state: terminalState };
      }
      if (isActiveTerminalPane(layout, terminalId)) {
        report("目标已是当前终端，无需聚焦");
        return { ok: true, terminalId, existing: true, alreadyFocused: true };
      }
      report("布局确认目标未激活，聚焦目标终端", { terminalId, state: terminalState });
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

  async function startSession(input, report) {
    const storageKey = "term:" + input.agent + ":" + input.id;
    if (input.agent === "codex") {
      const ws = await orca.host.call("workspace.list");
      let workspaceId = input.workspaceId;
      if (!workspaceId) {
        const normalizedCwd = norm(input.cwd);
        for (const workspace of ws.workspaces) {
          const workspacePath = norm(workspace.path);
          if (normalizedCwd && workspacePath &&
            (normalizedCwd.startsWith(workspacePath) || workspacePath.startsWith(normalizedCwd))) {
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
      orca.log("codex resume: started=" + result.started + " term=" + result.terminalId);
      report("agent.resume 返回", { started: result.started, terminalId: result.terminalId });
      await orca.storage.set(storageKey, result.terminalId);
      await focusSession({
        agent: "codex",
        workspaceId,
        terminalId: result.terminalId,
        workspace: ws.workspaces.find(workspace => workspace.id === workspaceId)
      }, report);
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
        const normalizedCwd = norm(cwd);
        for (const workspace of ws.workspaces) {
          const workspacePath = norm(workspace.path);
          if (normalizedCwd && workspacePath &&
            (normalizedCwd.indexOf(workspacePath) === 0 || workspacePath.indexOf(normalizedCwd) === 0)) {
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
      orca.log("terminal created: " + result.terminalId);
      report("terminal.create 返回", { terminalId: result.terminalId });
      await orca.storage.set(storageKey, result.terminalId);
      await focusSession({
        workspaceId,
        terminalId: result.terminalId,
        workspace: ws.workspaces.find(workspace => workspace.id === workspaceId)
      }, report);
      return { ok: true, terminalId: result.terminalId, existing: false };
    }

    throw new Error("Unknown agent: " + input.agent);
  }

  function openSession(input, allowStart, context) {
    if (!input?.id || !["codex", "rpi"].includes(input.agent)) throw new Error("Invalid session");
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

  return {
    listAllAgents,
    resolveTerminalState,
    isCurrentSession,
    openSession
  };
}
