let shown = 10;
let days = 1;
let agentFilter = "all";
let statusFilter = "all";
let loading = false;
let refreshQueued = false;
let refreshTimer = null;
let refreshInterval = 5;
let changeRefreshTimer = null;
let catalogRefreshTimer = null;
let catalogIntervalTimer = null;
let terminalOutputLoading = false;
let terminalOutputQueued = false;
let runtimeLoading = false;
let runtimeQueued = false;
let catalogLoading = false;
let catalogQueued = false;
let catalogRefreshAfterLoad = false;
let viewRevision = 0;
let openingSession = null;
const statuses = new Map();
let currentSessions = [];
const itemNodes = new Map();

function byId(id) {
  return document.getElementById(id);
}

function ago(timestamp) {
  if (!timestamp) return "";
  const diff = Math.max(0, Date.now() - timestamp);
  const minute = Math.floor(diff / 60000);
  if (minute < 1) return "now";
  if (minute < 60) return minute + "m";
  const hour = Math.floor(minute / 60);
  if (hour < 24) return hour + "h";
  const day = Math.floor(hour / 24);
  if (day < 7) return day + "d";
  return new Date(timestamp).toLocaleDateString();
}

function duration(ms) {
  const diff = Math.max(0, ms);
  const seconds = Math.floor(diff / 1000);
  if (seconds < 60) return seconds + "s";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + "m " + (seconds % 60) + "s";
  return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
}

function executionTime(session) {
  const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  if (state === "working") {
    const startedAt = Number(session.lastUserAt);
    if (!startedAt) return "";
    return "running " + duration(Date.now() - startedAt);
  }
  const start = Number(session.lastUserAt);
  const end = Number(session.lastAssistantAt);
  if (!start || !end) return "";
  return "done " + duration(end - start);
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function projectName(cwd) {
  const parts = String(cwd || "").replace(/\\/g, "/").split("/").filter(Boolean);
  return parts[parts.length - 1] || "-";
}

function normalizeStatus(value) {
  const status = String(value || "").toLowerCase();
  if (/(fail|error|abort|crash|stopped|terminated|exit|exited|cancelled|canceled)/.test(status)) return "failed";
  if (/(complete|completed|success|done|finished)/.test(status)) return "done";
  if (/(permission|approval|approve)/.test(status)) return "waiting";
  if (/(ask|question|input|waiting|blocked|paused)/.test(status)) return "waiting";
  if (/(working|running|thinking|busy|active)/.test(status)) return "working";
  return "done";
}

function statusLabel(status) {
  const labels = { working: "Working", done: "Done", failed: "Failed", waiting: "Waiting", idle: "Done" };
  return labels[status] || "Idle";
}

function statusKey(session) {
  return session.agent + ":" + session.id;
}

function sessionName(session) {
  return session.title || session.id.slice(0, 8);
}

function currentSessionInput(session, traceId) {
  return {
    id: session.id,
    agent: session.agent,
    title: session.title || "",
    terminalId: session.terminalId || null,
    workspaceId: session.workspaceId || null,
    traceId
  };
}

function sessionInfo(session) {
  const status = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  return JSON.stringify({
    id: session.id,
    agent: session.agent,
    name: sessionName(session),
    status,
    path: session.cwd || "",
    workspaceId: session.workspaceId || null,
    terminalId: session.terminalId || null,
    createdAt: session.createdAt || null,
    updatedAt: session.updatedAt || null,
    messageCount: session.messageCount || 0,
    lastUserMessage: session.lastUserMessage || session.firstMessage || "",
    lastAssistantMessage: session.lastMessage || ""
  }, null, 2);
}

function previewText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function appendPreview(parent, kind, value, skipValue) {
  const text = previewText(value);
  if (!text || text === previewText(skipValue)) return;
  const node = element("div", "preview " + kind);
  node.appendChild(document.createTextNode(text));
  parent.appendChild(node);
}

function updatePreview(node, value) {
  if (!node) return;
  const text = previewText(value);
  if (!text) return;
  node.replaceChildren(document.createTextNode(text));
}

const sessionHover = byId("sessionHover");
let hoverKey = "";

function sessionInfoRows(session) {
  const status = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  return [
    ["会话 ID", session.id],
    ["智能体", agentName(session.agent)],
    ["状态", hoverStatusLabel(status)],
    ["路径", session.cwd || "-"],
    ["工作区", session.workspaceId || "-"],
    ["终端", session.terminalId || "-"],
    ["消息数", session.messageCount ? String(session.messageCount) : "-"],
    ["执行时间", hoverExecutionTime(session, status) || "-"],
    ["更新时间", ago(session.updatedAt || session.createdAt) || "-"]
  ];
}

function agentName(agent) {
  return agent === "rpi" ? "RPI" : "Codex";
}

function hoverStatusLabel(status) {
  const labels = { working: "运行中", done: "已完成", failed: "失败", waiting: "等待中", idle: "已完成" };
  return labels[status] || "空闲";
}

function hoverExecutionTime(session, status) {
  const start = Number(session.lastUserAt);
  if (!start) return "";
  if (status === "working") return "已运行 " + duration(Date.now() - start);
  const end = Number(session.lastAssistantAt);
  if (!end) return "";
  return "耗时 " + duration(end - start);
}

function showSessionHover(session) {
  const key = statusKey(session);
  if (hoverKey === key) return;
  hoverKey = key;
  const card = element("div", "hover-card");
  card.appendChild(sessionDetailBody(session));
  sessionHover.replaceChildren(card);
  sessionHover.setAttribute("aria-hidden", "false");
  sessionHover.classList.add("open");
  positionSessionHover();
}

function sessionDetailBody(session) {
  const card = document.createDocumentFragment();
  const header = element("div", "hover-header");
  const logo = document.createElement("img");
  logo.alt = agentName(session.agent);
  logo.className = "hover-logo";
  logo.src = session.agent === "rpi" ? "logos/rpi.svg" : "logos/codex.svg";
  const heading = element("div", "hover-heading");
  heading.appendChild(element("div", "hover-title", sessionName(session)));
  const status = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  const chip = element("span", "hover-state " + status, hoverStatusLabel(status));
  heading.appendChild(chip);
  header.appendChild(logo);
  header.appendChild(heading);
  card.appendChild(header);
  const grid = element("div", "hover-grid");
  sessionInfoRows(session).forEach(function(row) {
    grid.appendChild(element("span", "hover-label", row[0]));
    grid.appendChild(element("span", "hover-value", row[1]));
  });
  card.appendChild(grid);
  const messages = element("div", "hover-messages");
  if (session.lastUserMessage) {
    messages.appendChild(element("div", "hover-caption user", "用户"));
    const user = element("div", "hover-preview user");
    user.innerHTML = SessionMarkdown.render(session.lastUserMessage);
    messages.appendChild(user);
  }
  if (session.lastMessage) {
    messages.appendChild(element("div", "hover-caption assistant", "模型"));
    const assistant = element("div", "hover-preview assistant");
    assistant.innerHTML = SessionMarkdown.render(session.lastMessage);
    messages.appendChild(assistant);
  }
  if (messages.childElementCount) card.appendChild(messages);
  return card;
}

function positionSessionHover() {
  const card = sessionHover.firstElementChild;
  if (!card) return;
  const rect = card.getBoundingClientRect();
  const x = Number(sessionHover.dataset.x || 0);
  const y = Number(sessionHover.dataset.y || 0);
  const nextX = x + 14 + rect.width > window.innerWidth ? x - rect.width - 14 : x + 14;
  const nextY = Math.min(y, window.innerHeight - rect.height - 8);
  sessionHover.style.left = Math.max(8, nextX) + "px";
  sessionHover.style.top = Math.max(8, nextY) + "px";
}

function moveSessionHover(event) {
  sessionHover.dataset.x = String(event.clientX);
  sessionHover.dataset.y = String(event.clientY);
  if (sessionHover.classList.contains("open")) positionSessionHover();
}

function hideSessionHover() {
  hoverKey = "";
  sessionHover.classList.remove("open");
  sessionHover.setAttribute("aria-hidden", "true");
  sessionHover.replaceChildren();
  sessionHover.style.left = "0px";
  sessionHover.style.top = "0px";
}

let expandedKey = "";

function collapseSessionDetail() {
  if (!expandedKey) return;
  const item = itemNodes.get(expandedKey);
  const detail = byId("sessionDetail");
  if (detail) detail.remove();
  if (item) {
    item.classList.remove("expanded");
    item.setAttribute("aria-expanded", "false");
  }
  expandedKey = "";
}

function expandSessionDetail(session, item) {
  collapseSessionDetail();
  expandedKey = statusKey(session);
  const card = element("div", "hover-card");
  card.appendChild(sessionDetailBody(session));
  const detail = element("div", "session-detail");
  detail.id = "sessionDetail";
  detail.appendChild(card);
  item.insertAdjacentElement("afterend", detail);
  item.classList.add("expanded");
  item.setAttribute("aria-expanded", "true");
}

function toggleSessionDetail(session, item) {
  if (expandedKey === statusKey(session)) {
    collapseSessionDetail();
    return;
  }
  expandSessionDetail(session, item);
}

function restoreSessionDetail() {
  if (!expandedKey) return;
  const item = itemNodes.get(expandedKey);
  if (!item) {
    expandedKey = "";
    return;
  }
  const session = currentSessions.find(function(entry) { return statusKey(entry) === expandedKey; });
  if (!session) {
    expandedKey = "";
    return;
  }
  if (byId("sessionDetail")) return;
  expandSessionDetail(session, item);
}

function sessionItem(session) {
  const item = element("button", "item");
  if (session.unread) item.classList.add("unread");
  item.setAttribute("aria-expanded", "false");

  const badge = element("div", "badge " + session.agent);
  const logo = document.createElement("img");
  logo.alt = session.agent;
  logo.loading = "lazy";
  logo.src = session.agent === "rpi" ? "logos/rpi.svg" : "logos/codex.svg";
  badge.appendChild(logo);

  const main = element("div", "main");
  const heading = element("div", "heading");
  const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  heading.appendChild(element("span", "state " + state, statusLabel(state)));
  heading.appendChild(element("div", "title", session.title || session.id.slice(0, 8)));
  main.appendChild(heading);
  appendPreview(main, "user", session.lastUserMessage || session.firstMessage, session.title);
  appendPreview(main, "assistant", session.lastMessage);

  const meta = element("div", "meta");
  meta.appendChild(element("span", "project", projectName(session.cwd)));
  if (session.unread) meta.appendChild(element("span", "unread-pill", "NEW"));
  if (session.messageCount) meta.appendChild(element("span", null, session.messageCount + " msgs"));
  const execution = executionTime(session);
  if (execution) meta.appendChild(element("span", "execution", execution));
  main.appendChild(meta);

  const side = element("div", "side");
  side.appendChild(element("div", "time", ago(session.updatedAt || session.createdAt)));

  item.appendChild(badge);
  item.appendChild(main);
  item.appendChild(side);
  item.dataset.key = statusKey(session);
  item.addEventListener("click", function(event) {
    event.preventDefault();
    event.stopPropagation();
    if (event.detail > 1) return;
    toggleSessionDetail(session, item);
  });
  item.addEventListener("dblclick", function(event) {
    event.preventDefault();
    event.stopPropagation();
    if (openingSession) {
      logSession("双击已屏蔽（操作进行中） " + session.id);
      return;
    }
    logSession("双击 → 判断当前 session " + session.id);
    openSession(session, item);
  });
  item.addEventListener("pointerenter", function(event) {
    moveSessionHover(event);
    showSessionHover(session);
  });
  item.addEventListener("pointermove", moveSessionHover);
  item.addEventListener("pointerleave", function() {
    hideSessionHover();
  });
  item.addEventListener("contextmenu", function(event) {
    event.preventDefault();
    event.stopPropagation();
    openSessionMenu(session, event.clientX, event.clientY);
  });
  return item;
}

const sessionMenu = byId("sessionMenu");

function closeSessionMenu() {
  sessionMenu.classList.remove("open");
}

function positionSessionMenu(x, y) {
  const rect = sessionMenu.getBoundingClientRect();
  sessionMenu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + "px";
  sessionMenu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + "px";
}

function openSessionMenu(session, x, y) {
  const actions = [
    { label: "复制 Session ID", value: session.id },
    { label: "复制会话信息", value: sessionInfo(session) },
    { label: "复制路径", value: session.cwd || "" },
    { label: "复制名称", value: sessionName(session) }
  ];
  sessionMenu.replaceChildren(...actions.map(function(action) {
    const button = element("button", null, action.label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.addEventListener("click", async function(event) {
      event.stopPropagation();
      try {
        await copyText(action.value, action.label);
      } catch (error) {
        console.error(error);
        logSession(action.label + "失败：" + (error.message || error), true);
      }
      closeSessionMenu();
    });
    return button;
  }));
  sessionMenu.classList.add("open");
  sessionMenu.style.left = "0px";
  sessionMenu.style.top = "0px";
  positionSessionMenu(x, y);
}

async function copyText(value, label) {
  const text = String(value || "");
  if (!text) {
    logSession(label + "跳过：内容为空", true);
    return;
  }
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(text);
      logSession("已复制：" + label + "：" + text.replace(/\s+/g, " ").slice(0, 120));
      return;
    } catch (error) {
      console.warn("clipboard API failed:", error);
    }
  }
  const helper = document.createElement("textarea");
  helper.value = text;
  helper.setAttribute("readonly", "readonly");
  helper.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.appendChild(helper);
  helper.select();
  const copied = document.execCommand("copy");
  helper.remove();
  if (!copied) throw new Error("浏览器复制命令失败");
  logSession("已复制：" + label + "：" + text.replace(/\s+/g, " ").slice(0, 120));
}

document.addEventListener("click", closeSessionMenu);
document.addEventListener("contextmenu", function(event) {
  if (!event.target.closest(".item")) closeSessionMenu();
});
document.addEventListener("keydown", function(event) {
  if (event.key === "Escape") closeSessionMenu();
});
byId("list").addEventListener("scroll", closeSessionMenu);
byId("list").addEventListener("scroll", hideSessionHover);
window.addEventListener("blur", closeSessionMenu);
window.addEventListener("blur", hideSessionHover);
window.addEventListener("resize", hideSessionHover);

function emptyState(title) {
  const node = element("div", "empty");
  node.appendChild(element("strong", null, "○"));
  node.appendChild(element("div", null, title));
  return node;
}

function render(sessions) {
  const list = byId("list");
  itemNodes.clear();
  list.replaceChildren();
  byId("count").textContent = sessions.length ? " " + sessions.length : "";
  if (!sessions.length) {
    list.appendChild(emptyState("No sessions in this range"));
    return;
  }
  sessions.forEach(function(session) {
    const node = sessionItem(session);
    itemNodes.set(statusKey(session), node);
    list.appendChild(node);
  });
  restoreSessionDetail();
}

function updateSessionItem(session) {
  const node = itemNodes.get(statusKey(session));
  if (!node) return;
  node.classList.toggle("unread", Boolean(session.unread));
  const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  const stateNode = node.querySelector(".state");
  if (stateNode) {
    stateNode.className = "state " + state;
    stateNode.textContent = statusLabel(state);
  }
  const titleNode = node.querySelector(".title");
  if (titleNode) titleNode.textContent = session.title || session.id.slice(0, 8);
  updatePreview(node.querySelector(".preview.user"), session.lastUserMessage || session.firstMessage);
  updatePreview(node.querySelector(".preview.assistant"), session.lastMessage);
  const projectNode = node.querySelector(".project");
  if (projectNode && session.cwd) projectNode.textContent = projectName(session.cwd);
  const executionNode = node.querySelector(".execution");
  if (executionNode) executionNode.textContent = executionTime(session);
  const countNode = Array.from(node.querySelectorAll(".meta span")).find(function(span) {
    return String(span.textContent || "").endsWith("msgs");
  });
  if (countNode && session.messageCount) countNode.textContent = session.messageCount + " msgs";
  const timeNode = node.querySelector(".time");
  if (timeNode) timeNode.textContent = ago(session.updatedAt || session.createdAt);
  let pill = node.querySelector(".unread-pill");
  if (session.unread && !pill) {
    const meta = node.querySelector(".meta");
    if (meta) meta.appendChild(element("span", "unread-pill", "NEW"));
  } else if (!session.unread && pill) {
    pill.remove();
  }
}

function refreshExecutionTimes() {
  currentSessions.forEach(function(session) {
    const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
    if (state !== "working") return;
    const node = itemNodes.get(statusKey(session));
    const executionNode = node?.querySelector(".execution");
    if (executionNode) executionNode.textContent = executionTime(session);
  });
}

function updateSessionStatus(session, state) {
  session.status = state;
  statuses.set(statusKey(session), state);
  const item = itemNodes.get(statusKey(session));
  if (!item) return;
  const stateNode = item.querySelector(".state");
  if (stateNode) {
    stateNode.className = "state " + state;
    stateNode.textContent = statusLabel(state);
  }
}

function isPausedOrEndedStatus(value) {
  const state = normalizeStatus(value);
  return state === "done" || state === "failed" || state === "waiting";
}

function statusSession(payload) {
  const event = payload && payload.payload ? payload.payload : payload;
  const sessionId = event.sessionId || event.session_id || event.agentSessionId || event.id;
  const terminalId = event.terminalId || event.terminal_id;
  return function(session) {
    if (sessionId && session.id === sessionId) return true;
    return Boolean(session.terminalId && terminalId && session.terminalId === terminalId);
  };
}

function applyAgentStatus(payload) {
  const event = payload && payload.payload ? payload.payload : payload;
  const mainAgent = event.mainAgent || {};
  const status = mainAgent.outcome || mainAgent.state || event.status || event.state || event.type;
  if (!status) return;
  const state = normalizeStatus(status);
  const session = currentSessions.find(statusSession(payload));
  if (!session) {
    scheduleCatalogRefresh();
    return;
  }
  if (event.terminalId) session.terminalId = event.terminalId;
  if (statuses.get(statusKey(session)) !== state) {
    updateSessionStatus(session, state);
    window.orca.plugin.request("sessions.setStatus", {
      id: session.id,
      agent: session.agent,
      status: state
    }).catch(console.error);
  }
  if (isPausedOrEndedStatus(state)) {
    scheduleOutputRefresh(800);
    scheduleCatalogRefresh(1000);
  } else {
    scheduleOutputRefresh();
  }
}

async function refreshRuntime() {
  if (runtimeLoading) {
    runtimeQueued = true;
    return;
  }
  runtimeLoading = true;
  try {
    const result = await window.orca.plugin.request("sessions.runtime");
    if (!Array.isArray(result.agents)) throw new Error("Invalid runtime response");
    const bySession = new Map();
    const byTerminal = new Map();
    result.agents.forEach(function(agent) {
      if (agent.sessionId) bySession.set(String(agent.sessionId), agent);
      if (agent.terminalId) byTerminal.set(String(agent.terminalId), agent);
    });
    currentSessions.forEach(function(session) {
      const terminalRuntime = session.terminalId
        ? byTerminal.get(String(session.terminalId))
        : null;
      const runtime = bySession.get(session.id) ||
        (runtimeMatchesSession(terminalRuntime, session) ? terminalRuntime : null);
      if (!runtime) return;
      if (runtime.terminalId) session.terminalId = runtime.terminalId;
      if (runtime.workspaceId && !session.workspaceId) session.workspaceId = runtime.workspaceId;
      updateSessionStatus(session, normalizeStatus(runtime.state));
    });
  } catch (error) {
    console.warn("runtime refresh failed:", error);
  } finally {
    runtimeLoading = false;
    if (runtimeQueued) {
      runtimeQueued = false;
      setTimeout(refreshRuntime, 100);
    }
  }
}

function runtimeMatchesSession(agent, session) {
  return Boolean(agent && (agent.sessionId === session.id ||
    (!agent.sessionId && session.agent === "rpi")));
}

async function refreshCatalog() {
  if (loading) {
    catalogRefreshAfterLoad = true;
    return;
  }
  if (catalogLoading) {
    catalogQueued = true;
    return;
  }
  const revision = viewRevision;
  const query = {
    limit: shown,
    days,
    agent: agentFilter,
    status: statusFilter
  };
  catalogLoading = true;
  try {
    const result = await window.orca.plugin.request("sessions.catalog", query);
    if (revision !== viewRevision) return;
    if (!result.available || !Array.isArray(result.sessions)) return;
    const previous = new Map(currentSessions.map(function(session) {
      return [statusKey(session), session];
    }));
    const nextSessions = [];
    const nextNodes = [];
    const nextKeys = new Set();

    result.sessions.forEach(function(item) {
      const id = String(item.id || item.sessionId || "");
      if (!id) return;
      const agent = item.agent || "codex";
      const key = agent + ":" + id;
      const session = previous.get(key) || {
        id,
        agent,
        unread: false,
        terminalId: null
      };
      nextKeys.add(key);
      session.title = item.title || session.title || item.firstMessage || id.slice(0, 8);
      session.firstMessage = item.firstMessage || session.firstMessage || "";
      session.lastUserMessage = item.lastUserMessage || session.lastUserMessage || "";
      session.lastUserAt = item.lastUserAt || session.lastUserAt || null;
      session.lastAssistantAt = item.lastAssistantAt || session.lastAssistantAt || null;
      const itemUpdatedAt = item.updatedAt || item.createdAt || 0;
      if (!session.outputAt || itemUpdatedAt >= session.outputAt) {
        session.lastMessage = item.lastMessage || session.lastMessage || "";
        session.outputAt = 0;
      }
      session.updatedAt = Math.max(itemUpdatedAt, session.updatedAt || 0, session.outputAt || 0);
      session.createdAt = item.createdAt || session.createdAt || 0;
      session.messageCount = item.messageCount != null ? item.messageCount : session.messageCount || 0;
      session.cwd = item.cwd || session.cwd || "";
      session.workspaceId = item.workspaceId || session.workspaceId || null;
      session.terminalId = item.terminalId || session.terminalId || null;
      session.unread = item.unread == null ? Boolean(session.unread) : Boolean(item.unread);
      session.status = normalizeStatus(item.status || statuses.get(key) || session.status || "done");
      statuses.set(key, session.status);
      nextSessions.push(session);
      nextNodes.push(previous.has(key) ? itemNodes.get(key) || sessionItem(session) : sessionItem(session));
    });

    for (const [key] of previous) {
      if (!nextKeys.has(key)) statuses.delete(key);
    }
    currentSessions = nextSessions;
    itemNodes.clear();
    nextNodes.forEach(function(node, index) {
      const key = statusKey(nextSessions[index]);
      node.dataset.key = key;
      itemNodes.set(key, node);
    });
    const list = byId("list");
    if (!nextNodes.length) {
      list.replaceChildren(emptyState("No sessions in this range"));
    } else {
      list.replaceChildren(...nextNodes);
    }
    restoreSessionDetail();
    byId("count").textContent = nextSessions.length ? " " + nextSessions.length : "";
    nextSessions.forEach(updateSessionItem);
  } catch (error) {
    console.warn("catalog refresh failed:", error);
  } finally {
    catalogLoading = false;
    if (catalogQueued) {
      catalogQueued = false;
      if (revision === viewRevision) setTimeout(refreshCatalog, 100);
    }
  }
}

async function refreshTerminalOutputs() {
  if (terminalOutputLoading) {
    terminalOutputQueued = true;
    return;
  }
  terminalOutputLoading = true;
  try {
    const now = Date.now();
    const terminals = currentSessions
      .filter(session => session.terminalId && (
        ["working", "waiting"].includes(normalizeStatus(statuses.get(statusKey(session)) || session.status)) ||
        now - Number(session.updatedAt || 0) < 10000
      ))
      .slice(0, 40)
      .map(session => ({
        id: session.id,
        agent: session.agent,
        terminalId: session.terminalId,
        maxLines: 80
      }));
    if (!terminals.length) return;
    const result = await window.orca.plugin.request("sessions.output", { terminals });
    (result.outputs || []).forEach(function(output) {
      const session = currentSessions.find(item => item.id === output.id && item.terminalId === output.terminalId);
      if (!session || !output.ok) return;
      if (output.signature === session.outputSignature) return;
      session.outputSignature = output.signature;
      if (output.content && output.content !== session.lastMessage) {
        session.lastMessage = output.content;
        session.outputAt = result.at;
        session.updatedAt = result.at;
        updateSessionItem(session);
      }
    });
  } catch (error) {
    console.warn("terminal output refresh failed:", error);
  } finally {
    terminalOutputLoading = false;
    if (terminalOutputQueued) {
      terminalOutputQueued = false;
      setTimeout(function() { refreshTerminalOutputs(); }, 100);
    }
  }
}

function scheduleSessionRefresh() {
  scheduleOutputRefresh();
  scheduleCatalogRefresh();
}

window.orca.plugin.on("sessions.changed", scheduleSessionRefresh);
window.orca.plugin.on("sessions.refreshed", scheduleSessionRefresh);

function scheduleOutputRefresh(delay) {
  if (changeRefreshTimer) clearTimeout(changeRefreshTimer);
  changeRefreshTimer = setTimeout(function() {
    changeRefreshTimer = null;
    refreshRuntime();
    refreshTerminalOutputs();
  }, delay || 180);
}

function scheduleCatalogRefresh(delay) {
  if (catalogRefreshTimer) clearTimeout(catalogRefreshTimer);
  catalogRefreshTimer = setTimeout(function() {
    catalogRefreshTimer = null;
    refreshCatalog();
  }, delay == null ? 500 : delay);
}

async function load(options) {
  viewRevision++;
  if (catalogRefreshTimer) {
    clearTimeout(catalogRefreshTimer);
    catalogRefreshTimer = null;
  }
  if (loading) {
    refreshQueued = true;
    return;
  }
  loading = true;
  const revision = viewRevision;
  const silent = options && options.silent;
  const list = byId("list");
  const scrollTop = list.scrollTop;
  const hadContent = Boolean(list.firstElementChild);
  const status = element("div", "status", silent && hadContent ? "Refreshing…" : "Loading…");
  if (!silent || !hadContent) list.replaceChildren(status);
  byId("more").disabled = true;
  try {
    const result = await window.orca.plugin.request("sessions.list", {
      limit: shown,
      days,
      agent: agentFilter,
      status: statusFilter
    });
    if (revision !== viewRevision) return;
    if (!Array.isArray(result)) throw new Error("Invalid session list response");
    statuses.clear();
    currentSessions = result;
    render(result);
    list.scrollTop = scrollTop;
    byId("more").disabled = statusFilter === "all" && result.length < shown;
    byId("more").textContent = "Load 10 more";
  } catch (error) {
    console.error(error);
    if (revision === viewRevision && (!silent || !hadContent)) {
      list.replaceChildren(emptyState("Refresh failed"));
    }
    byId("more").disabled = false;
  } finally {
    loading = false;
    if (refreshQueued) {
      refreshQueued = false;
      catalogRefreshAfterLoad = false;
      setTimeout(function() { load({ silent: true }); }, 20);
    } else if (catalogRefreshAfterLoad) {
      catalogRefreshAfterLoad = false;
      setTimeout(refreshCatalog, 0);
    }
  }
}

function logSession(message, warning) {
  const log = byId("sessionLog");
  const row = element("div", warning ? "warning" : "");
  row.appendChild(element("time", null, new Date().toLocaleTimeString("zh-CN", { hour12: false }) + " "));
  row.appendChild(element("span", null, message));
  log.appendChild(row);
  while (log.childElementCount > 300) log.firstElementChild.remove();
  log.scrollTop = log.scrollHeight;
}

window.orca.plugin.on("sessions.progress", function(event) {
  logSession(event.message);
});

async function openSession(session, item) {
  if (openingSession) {
    logSession("[" + openingSession + "] 操作进行中，忽略单击 " + session.id);
    return;
  }
  const traceId = Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 7);
  openingSession = traceId;
  function report(message, warning) {
    logSession("[" + traceId + "] " + message, warning);
  }
  item.classList.add("active");
  try {
    report("单击 → 检查当前终端 " + JSON.stringify({
      agent: session.agent,
      sessionId: session.id,
      listedTerminalId: session.terminalId || null,
      listedStatus: session.status
    }));
    const input = currentSessionInput(session, traceId);
    let alreadyCurrent = false;
    try {
      const current = await window.orca.plugin.request("sessions.current", input);
      report("当前终端判断 " + JSON.stringify(current));
      alreadyCurrent = current.current === true;
    } catch (error) {
      report("当前终端判断失败，继续跳转：" + (error.message || error), true);
    }
    if (alreadyCurrent) {
      report("目标已是当前 session，跳过跳转");
      return;
    }
    report("目标不是当前 session → sessions.focus");
    let result = await window.orca.plugin.request("sessions.focus", input);
    report("sessions.focus 返回 " + JSON.stringify(result));
    if (result.alreadyFocused) report("目标已是当前终端，未重复聚焦");
    if (result.focusDeferred) report("已打开工作区；运行中的 Codex 请点击终端标签完成聚焦", true);

    if (result.needsResume) {
      report("未找到运行记录，等待确认恢复");
      const dialog = byId("resumeDialog");
      byId("resumeTitle").textContent = (session.title || session.id).slice(0, 80);
      dialog.returnValue = "cancel";
      dialog.showModal();
      await new Promise(function(resolve) {
        dialog.addEventListener("close", resolve, { once: true });
      });
      if (dialog.returnValue !== "resume") {
        report("已取消恢复");
        return;
      }
      report("用户确认恢复 → sessions.resume");
      result = await window.orca.plugin.request("sessions.resume", {
        id: session.id,
        agent: session.agent,
        confirmed: true,
        traceId,
        workspaceId: session.workspaceId,
        cwd: session.cwd
      });
      report("sessions.resume 返回 " + JSON.stringify(result));
    }

    if (result.choices) {
      const chooser = byId("terminalDialog");
      const choices = byId("terminalChoices");
      choices.replaceChildren();
      result.choices.forEach(function(candidate) {
        const button = element("button", "btn", [
          candidate.workspace, candidate.title, candidate.state, candidate.terminalId
        ].filter(Boolean).join(" · "));
        button.style.cssText = "height:auto;white-space:normal;overflow-wrap:anywhere;display:block;text-align:left";
        button.value = candidate.terminalId;
        choices.appendChild(button);
      });
      chooser.returnValue = "";
      chooser.showModal();
      await new Promise(function(resolve) {
        chooser.addEventListener("close", resolve, { once: true });
      });
      if (!chooser.returnValue) {
        report("已取消终端选择");
        return;
      }
      input.selectedTerminalId = chooser.returnValue;
      report("重新核对所选终端 " + input.selectedTerminalId);
      result = await window.orca.plugin.request("sessions.focus", input);
    }

    if (result.running && !result.ok) {
      report("已运行，但找不到终端。请从 Orca 终端列表切换。", true);
      return;
    }
    if (!result.ok) {
      report("跳转未执行：" + JSON.stringify(result), true);
      return;
    }
    if (result.terminalId) session.terminalId = result.terminalId;
    try {
      await window.orca.plugin.request("sessions.markRead", {
        id: session.id,
        agent: session.agent
      });
    } catch (error) {
      report("标记已读失败：" + (error.message || error), true);
    }
    session.unread = false;
    item.classList.remove("unread");
    const pill = item.querySelector(".unread-pill");
    if (pill) pill.remove();
    report("已标记为已读，打开流程结束");
  } catch (error) {
    console.error(error);
    report("操作失败：" + (error.message || error), true);
  } finally {
    openingSession = null;
    setTimeout(function() { item.classList.remove("active"); }, 1200);
  }
}

function selectChip(container, attribute, value) {
  container.querySelectorAll(".chip").forEach(function(chip) {
    chip.classList.toggle("on", chip.dataset[attribute] === String(value));
  });
}

byId("range").addEventListener("click", function(event) {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  days = Number(chip.dataset.days) || 0;
  selectChip(byId("range"), "days", days);
  shown = 10;
  load();
});

byId("agent").addEventListener("click", function(event) {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  agentFilter = chip.dataset.agent;
  selectChip(byId("agent"), "agent", agentFilter);
  shown = 10;
  load();
});

byId("status").addEventListener("click", function(event) {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  statusFilter = chip.dataset.status;
  selectChip(byId("status"), "status", statusFilter);
  shown = 10;
  load();
});

byId("refresh").addEventListener("click", function() { load(); });
byId("more").addEventListener("click", function() {
  shown += 10;
  load();
});

document.addEventListener("visibilitychange", function() {
  if (!document.hidden) {
    refreshRuntime();
    refreshCatalog();
    refreshTerminalOutputs();
  }
});

function setRefreshInterval(seconds) {
  refreshInterval = seconds;
  const catalogSeconds = Math.max(30, seconds * 6);
  byId("refreshInterval").value = String(seconds);
  byId("refreshInterval").title = "Pull terminal output every " + seconds +
    " seconds; scan session files every " + catalogSeconds + " seconds";
  if (refreshTimer) clearInterval(refreshTimer);
  if (catalogRefreshTimer) {
    clearTimeout(catalogRefreshTimer);
    catalogRefreshTimer = null;
  }
  if (catalogIntervalTimer) clearInterval(catalogIntervalTimer);
  refreshTimer = setInterval(function() {
    if (!document.hidden) {
      refreshRuntime();
      refreshTerminalOutputs();
    }
  }, seconds * 1000);
  catalogIntervalTimer = setInterval(function() {
    if (!document.hidden) refreshCatalog();
  }, catalogSeconds * 1000);
}

byId("refreshInterval").addEventListener("change", function(event) {
  setRefreshInterval(Number(event.target.value) || 5);
});

executionTimer = setInterval(function() {
  if (!document.hidden) refreshExecutionTimes();
}, 1000);

window.orca.plugin.on("sessions.runtime", function(payload) {
  if (!document.hidden) applyAgentStatus(payload);
});

load();
setRefreshInterval(refreshInterval);
