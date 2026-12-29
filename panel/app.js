let days = 1;
let agentFilter = "all";
let loading = false;
let refreshQueued = false;
let refreshTimer = null;
let refreshInterval = 5;
let changeRefreshTimer = null;
let catalogRefreshTimer = null;
let catalogIntervalTimer = null;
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
const SESSION_GROUPS = ["unread", "working", "waiting", "done", "failed", "archived"];
const UNREAD_STATUSES = new Set(["done", "waiting", "failed"]);
const groupHeadings = new Map();
const COLLAPSED_GROUPS_KEY = "rpi-sessions:collapsedGroups";
const collapsedGroups = loadCollapsedGroups();
let pendingReadKey = "";
let readGroupTimer = null;
let currentTerminal = null;
let currentTerminalKey = "";
let currentTerminalLoading = false;
let currentTerminalQueued = false;
let audioContext = null;
let notifySettings = {
  enabled: true,
  volume: 0.7,
  webhookUrl: "",
  feishuAppId: "",
  feishuAppSecret: ""
};

function byId(id) {
  return document.getElementById(id);
}

function ensureAudioContext() {
  if (audioContext) return audioContext;
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  try {
    audioContext = new AudioCtor();
  } catch (error) {
    console.warn("audio context unavailable:", error);
    audioContext = null;
  }
  return audioContext;
}

function unlockAudio() {
  const context = ensureAudioContext();
  if (context && context.state === "suspended") {
    context.resume().catch(function(error) {
      console.warn("audio resume failed:", error);
    });
  }
}

function playCompletionTone(volume) {
  const numeric = Number(volume);
  const level = Number.isFinite(numeric) ? Math.min(1, Math.max(0, numeric)) : 0.7;
  if (level <= 0) return;
  const context = ensureAudioContext();
  if (!context) return;
  const play = function() {
    const start = context.currentTime + 0.02;
    const notes = [880, 1174.66];
    notes.forEach(function(frequency, index) {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      const at = start + index * 0.16;
      oscillator.type = "sine";
      oscillator.frequency.setValueAtTime(frequency, at);
      gain.gain.setValueAtTime(0.0001, at);
      gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, level * 0.25), at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.28);
      oscillator.connect(gain);
      gain.connect(context.destination);
      oscillator.start(at);
      oscillator.stop(at + 0.3);
    });
  };
  if (context.state === "suspended") {
    context.resume().then(play).catch(function(error) {
      console.warn("completion tone failed:", error);
    });
  } else {
    play();
  }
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

function setText(node, value) {
  if (node && node.textContent !== value) node.textContent = value;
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

function terminalSessionKey(current) {
  if (!current) return "";
  const exactKey = current.agent && current.sessionId
    ? current.agent + ":" + current.sessionId
    : "";
  if (exactKey && currentSessions.some(function(session) {
    return statusKey(session) === exactKey;
  })) return exactKey;
  const terminalId = String(current.terminalId || "");
  if (terminalId) {
    const byTerminal = currentSessions.find(function(session) {
      return session.terminalId && String(session.terminalId) === terminalId;
    });
    if (byTerminal) return statusKey(byTerminal);
  }
  if (current.agent === "rpi") {
    const titleId = /^rpi\s+([a-zA-Z0-9_-]{8,})/i.exec(
      String(current.title || "").trim().replace(/^[^\p{L}\p{N}]+/u, "")
    );
    const id = String(current.sessionId || (titleId ? titleId[1] : ""));
    const byPrefix = id ? currentSessions.find(function(session) {
      return session.agent === "rpi" && (session.id === id ||
        (session.id.length >= 8 && session.id.startsWith(id)) ||
        (id.length >= 8 && id.startsWith(session.id)));
    }) : null;
    if (byPrefix) return statusKey(byPrefix);
  }
  return exactKey;
}

function applyCurrentTerminal(current) {
  currentTerminal = current || null;
  const key = terminalSessionKey(currentTerminal);
  if (key !== currentTerminalKey) {
    currentTerminalKey = key;
    syncCurrentHighlight();
  }
}

function syncCurrentHighlight() {
  itemNodes.forEach(function(node, key) {
    const isCurrent = Boolean(currentTerminalKey) && key === currentTerminalKey;
    node.classList.toggle("current", isCurrent);
    if (isCurrent) node.setAttribute("aria-current", "true");
    else node.removeAttribute("aria-current");
  });
}

function reconcileCurrentTerminal() {
  if (!currentTerminal) return;
  const key = terminalSessionKey(currentTerminal);
  if (key === currentTerminalKey) return;
  currentTerminalKey = key;
  syncCurrentHighlight();
}

async function refreshCurrentTerminal() {
  if (currentTerminalLoading) {
    currentTerminalQueued = true;
    return;
  }
  currentTerminalLoading = true;
  try {
    const result = await window.orca.plugin.request("sessions.currentTerminal");
    if (!result || typeof result !== "object") return;
    applyCurrentTerminal(result.current || null);
  } catch (error) {
    console.warn("current terminal refresh failed:", error);
  } finally {
    currentTerminalLoading = false;
    if (currentTerminalQueued) {
      currentTerminalQueued = false;
      setTimeout(refreshCurrentTerminal, 100);
    }
  }
}

function updateTerminalClosedTitle(node, session) {
  if (!node) return;
  const closed = session.terminalClosed === true;
  node.classList.toggle("terminal-closed", closed);
  if (closed) node.title = "该会话对应的终端已关闭";
  else node.removeAttribute("title");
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
  const lastUserMessage = session.lastUserMessageFull || session.lastUserMessage ||
    session.firstMessage || "";
  const lastAssistantMessage = session.lastAssistantMessage || session.lastMessage || "";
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
    lastUserMessage,
    lastAssistantMessage
  }, null, 2);
}

function previewText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function appendPreview(parent, kind, value, skipValue) {
  const text = previewText(value);
  if (!text || text === previewText(skipValue)) return;
  const node = element("div", "preview " + kind);
  node.dataset.source = String(value || "");
  node.innerHTML = SessionMarkdown.render(value);
  parent.appendChild(node);
}

function updatePreview(node, value) {
  if (!node) return;
  const text = previewText(value);
  if (!text) return;
  const source = String(value || "");
  if (node.dataset.source === source) return;
  node.dataset.source = source;
  node.innerHTML = SessionMarkdown.render(value);
}

function sessionInfoRows(session) {
  const status = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  return [
    ["会话 ID", session.id],
    ["智能体", agentName(session.agent)],
    ["状态", detailStatusLabel(status)],
    ["路径", session.cwd || "-"],
    ["工作区", session.workspaceId || "-"],
    ["终端", session.terminalId || "-"],
    ["消息数", session.messageCount ? String(session.messageCount) : "-"],
    ["执行时间", detailExecutionTime(session, status) || "-"],
    ["更新时间", ago(session.updatedAt || session.createdAt) || "-"]
  ];
}

function agentName(agent) {
  return agent === "rpi" ? "RPI" : "Codex";
}

function detailStatusLabel(status) {
  const labels = { working: "运行中", done: "已完成", failed: "失败", waiting: "等待中", idle: "已完成" };
  return labels[status] || "空闲";
}

function detailExecutionTime(session, status) {
  const start = Number(session.lastUserAt);
  if (!start) return "";
  if (status === "working") return "已运行 " + duration(Date.now() - start);
  const end = Number(session.lastAssistantAt);
  if (!end) return "";
  return "耗时 " + duration(end - start);
}

function sessionDetailBody(session) {
  const body = document.createDocumentFragment();
  const header = element("div", "detail-header");
  const logo = document.createElement("img");
  logo.alt = agentName(session.agent);
  logo.className = "detail-logo";
  logo.src = session.agent === "rpi" ? "logos/rpi.svg" : "logos/codex.svg";
  const heading = element("div", "detail-heading");
  const title = element("div", "detail-title", sessionName(session));
  updateTerminalClosedTitle(title, session);
  heading.appendChild(title);
  const status = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  const chip = element("span", "detail-state " + status, detailStatusLabel(status));
  heading.appendChild(chip);
  header.appendChild(logo);
  header.appendChild(heading);
  body.appendChild(header);
  const grid = element("div", "detail-grid");
  sessionInfoRows(session).forEach(function(row) {
    grid.appendChild(element("span", "detail-label", row[0]));
    grid.appendChild(element("span", "detail-value", row[1]));
  });
  body.appendChild(grid);
  const messages = element("div", "detail-messages");
  const userMessage = session.lastUserMessage || session.firstMessage;
  if (userMessage) {
    const user = element("div", "detail-message user");
    user.appendChild(element("div", "detail-caption user", "用户消息"));
    const userPreview = element("div", "detail-preview user");
    userPreview.dataset.source = String(userMessage || "");
    userPreview.innerHTML = SessionMarkdown.render(userMessage);
    user.appendChild(userPreview);
    messages.appendChild(user);
  }
  if (messages.childElementCount) body.appendChild(messages);
  return body;
}

let expandedKey = "";

function updateDetailToggle(toggle, expanded) {
  if (!toggle) return;
  const label = expanded ? "折叠会话详情" : "展开会话详情";
  toggle.setAttribute("aria-expanded", expanded ? "true" : "false");
  toggle.setAttribute("aria-label", label);
  toggle.title = label;
}

function collapseSessionDetail() {
  if (!expandedKey) return;
  const item = itemNodes.get(expandedKey);
  const toggle = item?.querySelector(".detail-toggle");
  const detail = byId("sessionDetail");
  if (detail) detail.remove();
  if (item) {
    item.classList.remove("expanded");
    updateDetailToggle(toggle, false);
  }
  expandedKey = "";
}

function expandSessionDetail(session, item) {
  collapseSessionDetail();
  expandedKey = statusKey(session);
  const detail = element("div", "session-detail");
  detail.id = "sessionDetail";
  detail.appendChild(sessionDetailBody(session));
  item.insertAdjacentElement("afterend", detail);
  item.classList.add("expanded");
  const toggle = item.querySelector(".detail-toggle");
  updateDetailToggle(toggle, true);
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

function syncSessionDetail(session) {
  if (!expandedKey || expandedKey !== statusKey(session)) return;
  const detail = byId("sessionDetail");
  if (!detail) return;

  const status = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  const chip = detail.querySelector(".detail-state");
  if (chip) {
    const className = "detail-state " + status;
    if (chip.className !== className) chip.className = className;
    setText(chip, detailStatusLabel(status));
  }
  const title = detail.querySelector(".detail-title");
  if (title) {
    setText(title, sessionName(session));
    updateTerminalClosedTitle(title, session);
  }

  const rows = sessionInfoRows(session);
  detail.querySelectorAll(".detail-value").forEach(function(node, index) {
    if (rows[index]) setText(node, rows[index][1]);
  });

  const preview = detail.querySelector(".detail-preview.user");
  if (preview) {
    const source = String(session.lastUserMessage || session.firstMessage || "");
    if (preview.dataset.source !== source) {
      const scrollTop = preview.scrollTop;
      preview.dataset.source = source;
      preview.innerHTML = SessionMarkdown.render(source);
      preview.scrollTop = scrollTop;
    }
  }
}

function sessionItem(session) {
  const item = element("div", "item");
  item.setAttribute("role", "button");
  item.tabIndex = 0;

  const rail = element("div", "rail");
  const badge = element("div", "badge " + session.agent);
  const logo = document.createElement("img");
  logo.alt = session.agent;
  logo.loading = "lazy";
  logo.src = session.agent === "rpi" ? "logos/rpi.svg" : "logos/codex.svg";
  badge.appendChild(logo);
  rail.appendChild(badge);
  const detailToggle = element("button", "detail-toggle", "▾");
  detailToggle.type = "button";
  detailToggle.setAttribute("aria-controls", "sessionDetail");
  updateDetailToggle(detailToggle, false);
  detailToggle.addEventListener("click", function(event) {
    event.preventDefault();
    event.stopPropagation();
    toggleSessionDetail(session, item);
  });
  detailToggle.addEventListener("dblclick", function(event) {
    event.preventDefault();
    event.stopPropagation();
  });
  rail.appendChild(detailToggle);

  const main = element("div", "main");
  const heading = element("div", "heading");
  const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  heading.appendChild(element("span", "state " + state, statusLabel(state)));
  const title = element("div", "title", sessionName(session));
  updateTerminalClosedTitle(title, session);
  heading.appendChild(title);
  main.appendChild(heading);
  appendPreview(main, "user", session.lastUserMessage || session.firstMessage, session.title);

  const meta = element("div", "meta");
  meta.appendChild(element("span", "project", projectName(session.cwd)));
  if (session.messageCount) meta.appendChild(element("span", null, session.messageCount + " msgs"));
  const execution = executionTime(session);
  if (execution) meta.appendChild(element("span", "execution", execution));
  main.appendChild(meta);

  const side = element("div", "side");
  side.appendChild(element("div", "time", ago(session.updatedAt || session.createdAt)));

  item.appendChild(rail);
  item.appendChild(main);
  item.appendChild(side);
  item.dataset.key = statusKey(session);
  item.addEventListener("click", function(event) {
    event.preventDefault();
    event.stopPropagation();
    if (event.detail > 1) return;
    const latest = currentSessions.find(entry => statusKey(entry) === statusKey(session)) || session;
    markSessionRead(latest, true);
    openSession(latest, item);
  });
  item.addEventListener("keydown", function(event) {
    if (event.target !== item) return;
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    event.stopPropagation();
    const latest = currentSessions.find(entry => statusKey(entry) === statusKey(session)) || session;
    markSessionRead(latest, true);
    openSession(latest, item);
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
  const latest = currentSessions.find(function(entry) {
    return statusKey(entry) === statusKey(session);
  }) || session;
  const actions = [
    { label: "复制 Session ID", value: latest.id },
    { label: "复制会话信息", value: sessionInfo(latest) },
    { label: "复制路径", value: latest.cwd || "" },
    { label: "复制名称", value: sessionName(latest) },
    {
      label: latest.archived ? "取消归档" : "归档",
      run: function() { return setSessionArchived(latest, !latest.archived); }
    }
  ];
  sessionMenu.replaceChildren(...actions.map(function(action) {
    const button = element("button", null, action.label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.addEventListener("click", async function(event) {
      event.stopPropagation();
      try {
        if (action.run) await action.run();
        else await copyText(action.value, action.label);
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

async function setSessionArchived(session, archived) {
  const key = statusKey(session);
  const current = currentSessions.find(function(entry) {
    return statusKey(entry) === key;
  });
  if (!current) return;
  const previousArchived = current.archived === true;
  const nextArchived = archived === true;
  if (previousArchived === nextArchived) return;
  current.archived = nextArchived;
  refreshSessionGroups();
  logSession((nextArchived ? "已归档：" : "已取消归档：") + sessionName(current));
  try {
    const result = await window.orca.plugin.request("sessions.setArchived", {
      id: current.id,
      agent: current.agent,
      archived: nextArchived
    });
    if (result?.ok !== true) throw new Error("未收到归档确认");
  } catch (error) {
    current.archived = previousArchived;
    refreshSessionGroups();
    throw error;
  }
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
window.addEventListener("blur", closeSessionMenu);

function emptyState(title) {
  const node = element("div", "empty");
  node.appendChild(element("strong", null, "○"));
  node.appendChild(element("div", null, title));
  return node;
}

function loadCollapsedGroups() {
  try {
    const stored = JSON.parse(localStorage.getItem(COLLAPSED_GROUPS_KEY) || "[]");
    if (!Array.isArray(stored)) return [];
    return new Set(stored.filter(group => SESSION_GROUPS.includes(group)));
  } catch (error) {
    console.warn("collapsed groups restore failed:", error);
    return [];
  }
}

function saveCollapsedGroups() {
  try {
    localStorage.setItem(COLLAPSED_GROUPS_KEY, JSON.stringify([...collapsedGroups]));
  } catch (error) {
    console.warn("collapsed groups save failed:", error);
  }
}

function sessionGroup(session) {
  if (session.archived) return "archived";
  if (session.status === "waiting") return "unread";
  return session.unread ? "unread" : session.status;
}

function sessionDisplayGroup(session) {
  if (session.archived) return "archived";
  if (session.status === "waiting") return "unread";
  const key = statusKey(session);
  return key === pendingReadKey && UNREAD_STATUSES.has(session.status)
    ? "unread"
    : sessionGroup(session);
}

function groupLabel(group) {
  if (group === "unread") return "未读";
  if (group === "archived") return "已归档";
  return detailStatusLabel(group);
}

function toggleGroup(group) {
  if (collapsedGroups.has(group)) {
    collapsedGroups.delete(group);
  } else {
    collapsedGroups.add(group);
    if (expandedKey) {
      const session = currentSessions.find(function(entry) {
        return statusKey(entry) === expandedKey;
      });
      if (session && sessionDisplayGroup(session) === group) collapseSessionDetail();
    }
  }
  saveCollapsedGroups();
  layoutSessionGroups(currentSessions);
}

function groupHeading(group, count) {
  let heading = groupHeadings.get(group);
  if (!heading) {
    heading = element("h2", "session-group " + group);
    const toggle = element("button", "group-toggle");
    toggle.type = "button";
    toggle.appendChild(element("span", "group-chevron", "›"));
    toggle.appendChild(element("span", "group-name", groupLabel(group)));
    toggle.appendChild(element("span", "group-count"));
    toggle.addEventListener("click", function(event) {
      event.preventDefault();
      event.stopPropagation();
      toggleGroup(group);
    });
    heading.appendChild(toggle);
    groupHeadings.set(group, heading);
  }
  const toggle = heading.querySelector(".group-toggle");
  const collapsed = collapsedGroups.has(group);
  const label = groupLabel(group);
  toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
  toggle.setAttribute("aria-label", (collapsed ? "展开" : "折叠") + label + "分组");
  toggle.title = (collapsed ? "展开" : "折叠") + label + "分组";
  setText(heading.querySelector(".group-count"), String(count));
  return heading;
}

function layoutSessionGroups(sessions) {
  const list = byId("list");
  const groups = new Map(SESSION_GROUPS.map(group => [group, []]));
  for (const session of sessions) {
    const key = statusKey(session);
    const group = sessionDisplayGroup(session);
    groups.get(group).push(key);
  }

  if (expandedKey) {
    const expandedSession = sessions.find(function(entry) {
      return statusKey(entry) === expandedKey;
    });
    if (!expandedSession || collapsedGroups.has(sessionDisplayGroup(expandedSession))) {
      collapseSessionDetail();
    }
  }

  let anchor = list.firstElementChild;
  const detail = byId("sessionDetail");
  function place(node) {
    if (node !== anchor) list.insertBefore(node, anchor);
    anchor = node.nextElementSibling;
  }

  for (const [group, keys] of groups) {
    if (!keys.length) continue;
    place(groupHeading(group, keys.length));
    if (collapsedGroups.has(group)) continue;
    for (const key of keys) {
      place(itemNodes.get(key));
      if (key === expandedKey && detail) place(detail);
    }
  }
  while (anchor) {
    const next = anchor.nextElementSibling;
    anchor.remove();
    anchor = next;
  }
}

function applySessions(sessions, retainNodes) {
  const list = byId("list");
  if (!sessions.length) {
    list.replaceChildren(emptyState("No sessions in this range"));
    itemNodes.clear();
    collapseSessionDetail();
    byId("count").textContent = "";
    return;
  }

  const nextKeys = new Set(sessions.map(statusKey));
  if (!retainNodes) {
    list.replaceChildren();
    itemNodes.clear();
  } else {
    for (const [key, node] of itemNodes) {
      if (!nextKeys.has(key)) {
        node.remove();
        itemNodes.delete(key);
      }
    }
    if (expandedKey && !nextKeys.has(expandedKey)) collapseSessionDetail();
  }

  sessions.forEach(function(session) {
    const key = statusKey(session);
    let node = retainNodes ? itemNodes.get(key) : null;
    if (!node) {
      node = sessionItem(session);
      itemNodes.set(key, node);
    }
    updateSessionItem(session);
  });
  reconcileCurrentTerminal();
  layoutSessionGroups(sessions);

  if (expandedKey) {
    const session = currentSessions.find(function(entry) { return statusKey(entry) === expandedKey; });
    if (session) syncSessionDetail(session);
  }
  byId("count").textContent = " " + sessions.length;
}

function render(sessions) {
  applySessions(sessions, false);
  restoreSessionDetail();
}

function updateUnreadBadge(session, node) {
  node.classList.toggle("unread", session.unread);
  const pill = node.querySelector(".unread-pill");
  if (session.unread && !pill) {
    node.querySelector(".meta").appendChild(element("span", "unread-pill", "未读"));
  } else if (!session.unread && pill) {
    pill.remove();
  }
}

function updateUnreadState(session) {
  const state = normalizeStatus(session.status || statuses.get(statusKey(session)) || "done");
  if (state === "waiting") {
    session.unread = true;
    return;
  }
  const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
  const readReplyCount = Number.isSafeInteger(session.readReplyCount)
    ? session.readReplyCount
    : 0;
  const neverReadNeedsAttention = session.readStatus == null &&
    (state === "waiting" || state === "failed");
  const statusChanged = session.readStatus != null && session.readStatus !== state;
  session.unread = session.readReplyCount !== null &&
    UNREAD_STATUSES.has(state) &&
    (replyCount > readReplyCount || statusChanged || neverReadNeedsAttention);
}

function mergeReadState(session, snapshot, previous = session) {
  const previousCount = Number.isSafeInteger(previous?.readReplyCount)
    ? previous.readReplyCount
    : 0;
  const snapshotCount = Number.isSafeInteger(snapshot.readReplyCount)
    ? snapshot.readReplyCount
    : null;
  session.replyCount = snapshot.replyCount;
  if (snapshotCount === null) {
    session.readReplyCount = previous?.readReplyCount ?? null;
  } else {
    session.readReplyCount = Math.max(previousCount, snapshotCount);
  }
  session.readStatus = snapshotCount !== null && snapshotCount < previousCount
    ? previous?.readStatus ?? snapshot.readStatus ?? null
    : snapshot.readStatus ?? previous?.readStatus ?? null;
  updateUnreadState(session);
}

function updateSessionItem(session) {
  const key = statusKey(session);
  const node = itemNodes.get(key);
  if (!node) return;
  const isCurrent = Boolean(currentTerminalKey) && key === currentTerminalKey;
  node.classList.toggle("current", isCurrent);
  if (isCurrent) node.setAttribute("aria-current", "true");
  else node.removeAttribute("aria-current");
  updateUnreadBadge(session, node);
  const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
  const stateNode = node.querySelector(".state");
  if (stateNode) {
    const className = "state " + state;
    if (stateNode.className !== className) stateNode.className = className;
    setText(stateNode, statusLabel(state));
  }
  const titleNode = node.querySelector(".title");
  if (titleNode) {
    setText(titleNode, sessionName(session));
    updateTerminalClosedTitle(titleNode, session);
  }
  updatePreview(node.querySelector(".preview.user"), session.lastUserMessage || session.firstMessage);
  const projectNode = node.querySelector(".project");
  if (projectNode && session.cwd) setText(projectNode, projectName(session.cwd));
  const executionNode = node.querySelector(".execution");
  if (executionNode) setText(executionNode, executionTime(session));
  const countNode = Array.from(node.querySelectorAll(".meta span")).find(function(span) {
    return String(span.textContent || "").endsWith("msgs");
  });
  if (countNode && session.messageCount) setText(countNode, session.messageCount + " msgs");
  const timeNode = node.querySelector(".time");
  if (timeNode) setText(timeNode, ago(session.updatedAt || session.createdAt));
}

function refreshExecutionTimes() {
  currentSessions.forEach(function(session) {
    const state = normalizeStatus(statuses.get(statusKey(session)) || session.status || "done");
    if (state !== "working") return;
    const node = itemNodes.get(statusKey(session));
    const executionNode = node?.querySelector(".execution");
    if (executionNode) setText(executionNode, executionTime(session));
  });
}

function updateSessionStatus(session, state) {
  const previousGroup = sessionGroup(session);
  session.status = state;
  statuses.set(statusKey(session), state);
  updateUnreadState(session);
  const item = itemNodes.get(statusKey(session));
  if (item) {
    updateUnreadBadge(session, item);
    syncSessionDetail(session);
    const stateNode = item.querySelector(".state");
    if (stateNode) {
      const className = "state " + state;
      if (stateNode.className !== className) stateNode.className = className;
      setText(stateNode, statusLabel(state));
    }
  }
  return previousGroup !== sessionGroup(session);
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
    if (updateSessionStatus(session, state)) refreshSessionGroups();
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
    let groupChanged = false;
    currentSessions.forEach(function(session) {
      const terminalRuntime = session.terminalId
        ? byTerminal.get(String(session.terminalId))
        : null;
      const runtime = bySession.get(session.id) ||
        (runtimeMatchesSession(terminalRuntime, session) ? terminalRuntime : null);
      if (!runtime) return;
      if (runtime.terminalId) session.terminalId = runtime.terminalId;
      if (runtime.workspaceId && !session.workspaceId) session.workspaceId = runtime.workspaceId;
      if (updateSessionStatus(session, normalizeStatus(runtime.state))) groupChanged = true;
    });
    if (groupChanged) refreshSessionGroups();
    reconcileCurrentTerminal();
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
    limit: 1000,
    days,
    agent: agentFilter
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
      session.lastUserMessageFull = item.lastUserMessageFull || session.lastUserMessageFull || "";
      session.lastAssistantMessage = item.lastAssistantMessage || session.lastAssistantMessage || "";
      session.imageUrls = Array.isArray(item.imageUrls) ? item.imageUrls : session.imageUrls || [];
      session.imagePaths = Array.isArray(item.imagePaths) ? item.imagePaths : session.imagePaths || [];
      session.imageDataUrl = item.imageDataUrl || session.imageDataUrl || null;
      session.hasImage = item.hasImage === true;
      session.lastUserAt = item.lastUserAt || session.lastUserAt || null;
      session.lastAssistantAt = item.lastAssistantAt || session.lastAssistantAt || null;
      session.updatedAt = item.updatedAt || item.createdAt || 0;
      session.createdAt = item.createdAt || session.createdAt || 0;
      session.messageCount = item.messageCount != null ? item.messageCount : session.messageCount || 0;
      session.cwd = item.cwd || session.cwd || "";
      session.workspaceId = item.workspaceId || session.workspaceId || null;
      session.terminalId = item.terminalId || session.terminalId || null;
      session.terminalClosed = item.terminalClosed === true;
      session.status = normalizeStatus(item.status || statuses.get(key) || session.status || "done");
      mergeReadState(session, item);
      statuses.set(key, session.status);
      nextSessions.push(session);
    });

    for (const [key] of previous) {
      if (!nextKeys.has(key)) statuses.delete(key);
    }
    currentSessions = nextSessions;
    applySessions(nextSessions, true);
    reconcileCurrentTerminal();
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

function scheduleSessionRefresh() {
  scheduleOutputRefresh();
  scheduleCatalogRefresh();
  refreshCurrentTerminal();
}

window.orca.plugin.on("sessions.changed", scheduleSessionRefresh);
window.orca.plugin.on("sessions.refreshed", scheduleSessionRefresh);

function scheduleOutputRefresh(delay) {
  if (changeRefreshTimer) clearTimeout(changeRefreshTimer);
  changeRefreshTimer = setTimeout(function() {
    changeRefreshTimer = null;
    refreshRuntime();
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
  try {
    const result = await window.orca.plugin.request("sessions.list", {
      limit: 1000,
      days,
      agent: agentFilter
    });
    if (revision !== viewRevision) return;
    if (!Array.isArray(result)) throw new Error("Invalid session list response");
    statuses.clear();
    const previous = new Map(currentSessions.map(session => [statusKey(session), session]));
    result.forEach(session => mergeReadState(session, session, previous.get(statusKey(session))));
    currentSessions = result;
    render(result);
    reconcileCurrentTerminal();
    list.scrollTop = scrollTop;
  } catch (error) {
    console.error(error);
    if (revision === viewRevision && (!silent || !hadContent)) {
      list.replaceChildren(emptyState("Refresh failed"));
    }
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
  byId("logCount").textContent = String(log.childElementCount);
  if (document.querySelector(".foot").classList.contains("log-open")) {
    log.scrollTop = log.scrollHeight;
  }
}

function setLogOpen(open) {
  const foot = document.querySelector(".foot");
  const toggle = byId("logToggle");
  foot.classList.toggle("log-open", open);
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  if (open) {
    const log = byId("sessionLog");
    log.scrollTop = log.scrollHeight;
  }
}

byId("logToggle").addEventListener("click", function() {
  setLogOpen(!document.querySelector(".foot").classList.contains("log-open"));
});

window.orca.plugin.on("sessions.progress", function(event) {
  logSession(event.message);
});

function refreshSessionGroups() {
  if (!loading && currentSessions.length) {
    applySessions(currentSessions, true);
  }
}

function moveReadSession() {
  clearTimeout(readGroupTimer);
  readGroupTimer = null;
  pendingReadKey = "";
  refreshSessionGroups();
}

function setReadCount(session, count, deferMove = false, readStatus) {
  const previousGroup = sessionGroup(session);
  session.readReplyCount = count;
  session.readStatus = readStatus === undefined ? session.status : readStatus;
  updateUnreadState(session);
  const key = statusKey(session);
  const item = itemNodes.get(key);
  if (item) updateUnreadBadge(session, item);
  if (previousGroup === sessionGroup(session)) return;
  if (deferMove) {
    clearTimeout(readGroupTimer);
    pendingReadKey = key;
    readGroupTimer = setTimeout(moveReadSession, 500);
  } else {
    if (pendingReadKey === key) moveReadSession();
    else refreshSessionGroups();
  }
}

async function markSessionRead(session, deferMove) {
  const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
  const status = normalizeStatus(session.status || "done");
  const readReplyCount = Number.isSafeInteger(session.readReplyCount)
    ? session.readReplyCount
    : 0;
  const alreadyRead = session.readReplyCount !== null &&
    session.readStatus === status &&
    replyCount <= readReplyCount;
  if (alreadyRead) return;
  const key = statusKey(session);
  const previousCount = session.readReplyCount;
  const previousStatus = session.readStatus;
  setReadCount(session, replyCount, deferMove, status);
  try {
    const result = await window.orca.plugin.request("sessions.markRead", {
      id: session.id,
      agent: session.agent,
      replyCount,
      status
    });
    if (!result?.ok || !Number.isSafeInteger(result.replyCount) || result.replyCount < replyCount) {
      throw new Error("未收到已读确认");
    }
    const current = currentSessions.find(entry => statusKey(entry) === key);
    if (current && (result.replyCount > current.readReplyCount ||
        (result.status && result.status !== current.readStatus))) {
      setReadCount(current, result.replyCount, false, result.status || status);
    }
  } catch (error) {
    const current = currentSessions.find(entry => statusKey(entry) === key);
    if (current && current.readReplyCount === replyCount && current.readStatus === status) {
      setReadCount(current, previousCount, false, previousStatus);
    }
    logSession("标记已读失败：" + (error.message || error), true);
  }
}

function formatNotifyVolume(value) {
  const numeric = Number(value);
  const percent = Number.isFinite(numeric) ? Math.round(Math.min(1, Math.max(0, numeric)) * 100) : 70;
  return percent + "%";
}

function syncNotifyDialog(settings) {
  const enabled = byId("notifyEnabled");
  const volume = byId("notifyVolume");
  const webhook = byId("notifyWebhook");
  const appId = byId("notifyFeishuAppId");
  const appSecret = byId("notifyFeishuAppSecret");
  const level = Number.isFinite(Number(settings.volume)) ? Number(settings.volume) : 0.7;
  if (enabled) enabled.checked = settings.enabled !== false;
  if (volume) volume.value = String(Math.round(level * 100));
  if (webhook) webhook.value = settings.webhookUrl || "";
  if (appId) appId.value = settings.feishuAppId || "";
  if (appSecret) appSecret.value = settings.feishuAppSecret || "";
  byId("notifyVolumeValue").textContent = formatNotifyVolume(level);
}

function setNotifyStatus(message, warning) {
  const node = byId("notifyStatus");
  if (!node) return;
  node.textContent = message || "";
  node.classList.toggle("warning", warning === true);
}

async function loadNotifySettings() {
  try {
    const result = await window.orca.plugin.request("notifications.get");
    if (result && typeof result === "object") {
      notifySettings = {
        enabled: result.enabled !== false,
        volume: Number.isFinite(Number(result.volume)) ? Number(result.volume) : 0.7,
        webhookUrl: typeof result.webhookUrl === "string" ? result.webhookUrl : "",
        feishuAppId: typeof result.feishuAppId === "string" ? result.feishuAppId : "",
        feishuAppSecret: typeof result.feishuAppSecret === "string" ? result.feishuAppSecret : ""
      };
    }
  } catch (error) {
    console.warn("notify settings load failed:", error);
  }
  return notifySettings;
}

async function openNotifyDialog() {
  setNotifyStatus("", false);
  await loadNotifySettings();
  syncNotifyDialog(notifySettings);
  const dialog = byId("notifyDialog");
  dialog.returnValue = "cancel";
  dialog.showModal();
}

byId("notifySettings").addEventListener("click", function() {
  openNotifyDialog();
});

byId("notifyVolume").addEventListener("input", function(event) {
  byId("notifyVolumeValue").textContent = formatNotifyVolume(Number(event.target.value) / 100);
});

byId("notifyTestSound").addEventListener("click", function() {
  playCompletionTone(Number(byId("notifyVolume").value) / 100);
  setNotifyStatus("已播放测试提示音", false);
});

byId("notifyTest").addEventListener("click", async function() {
  const webhook = byId("notifyWebhook").value.trim();
  setNotifyStatus("正在发送测试消息…", false);
  try {
    await window.orca.plugin.request("notifications.test", { webhookUrl: webhook });
    setNotifyStatus("测试消息已发送", false);
  } catch (error) {
    setNotifyStatus(error.message || "测试发送失败", true);
  }
});

byId("notifySave").addEventListener("click", async function() {
  const payload = {
    enabled: byId("notifyEnabled").checked,
    volume: Number(byId("notifyVolume").value) / 100,
    webhookUrl: byId("notifyWebhook").value.trim(),
    feishuAppId: byId("notifyFeishuAppId").value.trim(),
    feishuAppSecret: byId("notifyFeishuAppSecret").value.trim()
  };
  setNotifyStatus("正在保存…", false);
  try {
    const saved = await window.orca.plugin.request("notifications.save", payload);
    if (saved && typeof saved === "object") notifySettings = saved;
    logSession("通知设置已保存");
    byId("notifyDialog").close();
  } catch (error) {
    setNotifyStatus(error.message || "保存失败", true);
  }
});

window.orca.plugin.on("notifications.alert", function(payload) {
  const volume = payload?.volume != null ? payload.volume : notifySettings.volume;
  playCompletionTone(volume);
});

window.orca.plugin.on("notifications.error", function(payload) {
  if (payload?.message) logSession(payload.message, true);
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
    if (result.terminalId) {
      session.terminalId = result.terminalId;
      session.terminalClosed = false;
      updateSessionItem(session);
      syncSessionDetail(session);
      applyCurrentTerminal({
        workspaceId: session.workspaceId,
        terminalId: result.terminalId,
        title: session.title || null,
        sessionId: session.id,
        agent: session.agent
      });
    }
    if (result.focusDeferred) {
      report("已打开工作区，请点击终端标签完成聚焦", true);
      return;
    }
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

function selectedChipLabel(container) {
  const chip = container.querySelector(".chip.on");
  return chip ? chip.textContent.trim() : "";
}

function updateFilterSummary() {
  const summary = [
    selectedChipLabel(byId("range")),
    selectedChipLabel(byId("agent"))
  ].filter(Boolean).join(" · ");
  byId("filterSummary").textContent = summary;
}

function setFiltersOpen(open) {
  const toggle = byId("filterToggle");
  const filters = byId("filters");
  toggle.setAttribute("aria-expanded", open ? "true" : "false");
  filters.classList.toggle("open", open);
}

byId("filterToggle").addEventListener("click", function() {
  setFiltersOpen(byId("filterToggle").getAttribute("aria-expanded") !== "true");
});

byId("range").addEventListener("click", function(event) {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  days = Number(chip.dataset.days) || 0;
  selectChip(byId("range"), "days", days);
  updateFilterSummary();
  load();
});

byId("agent").addEventListener("click", function(event) {
  const chip = event.target.closest(".chip");
  if (!chip) return;
  agentFilter = chip.dataset.agent;
  selectChip(byId("agent"), "agent", agentFilter);
  updateFilterSummary();
  load();
});

byId("refresh").addEventListener("click", function() { load(); });

["click", "keydown", "pointerdown", "touchstart"].forEach(function(type) {
  document.addEventListener(type, unlockAudio, { capture: true, passive: true });
});

document.addEventListener("visibilitychange", function() {
  if (!document.hidden) {
    refreshRuntime();
    refreshCatalog();
    refreshCurrentTerminal();
  }
});

function setRefreshInterval(seconds) {
  refreshInterval = seconds;
  const catalogSeconds = Math.max(30, seconds * 6);
  byId("refreshInterval").value = String(seconds);
  byId("refreshInterval").title = "每 " + seconds + " 秒刷新运行状态；每 " +
    catalogSeconds + " 秒扫描会话文件";
  if (refreshTimer) clearInterval(refreshTimer);
  if (catalogRefreshTimer) {
    clearTimeout(catalogRefreshTimer);
    catalogRefreshTimer = null;
  }
  if (catalogIntervalTimer) clearInterval(catalogIntervalTimer);
  refreshTimer = setInterval(function() {
    if (!document.hidden) {
      refreshRuntime();
      refreshCurrentTerminal();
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

setInterval(function() {
  if (!document.hidden) refreshCurrentTerminal();
}, 1500);

window.orca.plugin.on("sessions.runtime", function(payload) {
  if (!document.hidden) applyAgentStatus(payload);
});

updateFilterSummary();
loadNotifySettings();
load();
setRefreshInterval(refreshInterval);
refreshCurrentTerminal();
