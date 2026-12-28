const SETTINGS_KEY = "notify:settings";
const STATE_KEY = "notify:state";
const DEFAULT_WEBHOOK_URL =
  "https://open.feishu.cn/open-apis/bot/v2/hook/59b1af64-3413-4785-9635-0402951ed380";
const DEFAULT_VOLUME = 0.7;
const MAX_STATE_ENTRIES = 4000;
const WEBHOOK_TIMEOUT_MS = 8000;

const DEFAULT_NOTIFICATION_SETTINGS = Object.freeze({
  enabled: true,
  volume: DEFAULT_VOLUME,
  webhookUrl: DEFAULT_WEBHOOK_URL
});

function clampVolume(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_VOLUME;
  return Math.min(1, Math.max(0, number));
}

function normalizeWebhookUrl(value) {
  const text = String(value ?? "").trim();
  if (!text) return "";
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error("飞书 Webhook 地址格式无效");
  }
  const localHttp = url.protocol === "http:" &&
    (url.hostname === "localhost" || url.hostname === "127.0.0.1");
  if (url.protocol !== "https:" && !localHttp) {
    throw new Error("飞书 Webhook 必须使用 https 地址");
  }
  return url.toString();
}

function normalizeSettings(value, base = DEFAULT_NOTIFICATION_SETTINGS) {
  const source = value && typeof value === "object" ? value : {};
  const settings = { ...base };
  if (typeof source.enabled === "boolean") settings.enabled = source.enabled;
  if (source.volume != null) settings.volume = clampVolume(source.volume);
  if (typeof source.webhookUrl === "string") {
    try {
      settings.webhookUrl = normalizeWebhookUrl(source.webhookUrl);
    } catch {}
  }
  return settings;
}

function truncateText(value, maxLength) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1) + "…";
}

function formatCompletionMessage(session, at) {
  const lines = [
    "✅ 任务已完成（未读）",
    "会话：" + truncateText(session.title || session.id, 120),
    "智能体：" + (session.agent === "rpi" ? "RPI" : "Codex"),
    "路径：" + (session.cwd || "-"),
    "时间：" + new Date(at || Date.now()).toLocaleString("zh-CN", { hour12: false }),
    "会话 ID：" + session.id
  ];
  const userMessage = truncateText(session.lastUserMessage || session.firstMessage, 300);
  if (userMessage) lines.push("用户消息：" + userMessage);
  return lines.join("\n");
}

export async function sendFeishuMessage(webhookUrl, text, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        msg_type: "text",
        content: { text }
      }),
      signal: controller.signal
    });
    const raw = await response.text();
    let body = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {}
    if (!response.ok) {
      throw new Error("飞书 Webhook 返回 HTTP " + response.status);
    }
    const code = body?.code ?? body?.StatusCode;
    if (code != null && Number(code) !== 0) {
      const detail = body?.msg || body?.StatusMessage || raw.slice(0, 200);
      throw new Error("飞书 Webhook 返回错误 " + code + (detail ? "：" + detail : ""));
    }
    return { ok: true, response: body };
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("飞书 Webhook 请求超时");
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

export function createNotificationService(orca, options = {}) {
  const startedAt = Number(options.startedAt) || Date.now();
  let settings = null;
  let state = null;
  let disposed = false;
  let freshSnapshot = true;
  let pendingSessions = null;
  let running = false;
  let queue = Promise.resolve();

  async function getSettings() {
    if (settings) return { ...settings };
    let stored = null;
    try {
      stored = await orca.storage.get(SETTINGS_KEY);
    } catch (error) {
      orca.log("notification settings read failed: " + error.message);
    }
    settings = normalizeSettings(stored);
    return { ...settings };
  }

  async function saveSettings(input) {
    const current = await getSettings();
    const next = { ...current };
    if (input && typeof input === "object") {
      if (typeof input.enabled === "boolean") next.enabled = input.enabled;
      if (input.volume != null) next.volume = clampVolume(input.volume);
      if (typeof input.webhookUrl === "string") {
        next.webhookUrl = normalizeWebhookUrl(input.webhookUrl);
      }
    }
    await orca.storage.set(SETTINGS_KEY, next);
    settings = next;
    return { ...next };
  }

  async function ensureState() {
    if (state) return state;
    let stored = null;
    try {
      stored = await orca.storage.get(STATE_KEY);
    } catch (error) {
      orca.log("notification state read failed: " + error.message);
    }
    state = stored && typeof stored === "object" ? { ...stored } : {};
    return state;
  }

  async function persistState() {
    if (!state) return;
    try {
      await orca.storage.set(STATE_KEY, state);
    } catch (error) {
      orca.log("notification state save failed: " + error.message);
    }
  }

  function pruneState() {
    const keys = Object.keys(state);
    if (keys.length <= MAX_STATE_ENTRIES) return false;
    keys.sort((left, right) =>
      (Number(state[right]?.updatedAt) || 0) - (Number(state[left]?.updatedAt) || 0)
    );
    for (const key of keys.slice(MAX_STATE_ENTRIES)) delete state[key];
    return true;
  }

  async function isUnreadNow(session) {
    try {
      const stored = await orca.storage.get("read:" + session.agent + ":" + session.id);
      const replyCount = Number(session.replyCount || 0);
      if (Number.isSafeInteger(stored?.replyCount)) {
        return replyCount > stored.replyCount;
      }
      const legacyReadAt = Number(stored);
      if (Number.isFinite(legacyReadAt) && legacyReadAt > 0) {
        const lastReplyAt = Number(session.lastReplyAt);
        if (Number.isFinite(lastReplyAt) && lastReplyAt > 0) {
          return lastReplyAt > legacyReadAt;
        }
      }
      return session.unread === true;
    } catch {
      return session.unread === true;
    }
  }

  async function sendAlert(session, currentSettings) {
    const at = Date.now();
    try {
      orca.panels.post("notifications.alert", {
        sessionId: session.id,
        agent: session.agent,
        title: session.title || session.id,
        volume: currentSettings.volume,
        at
      });
    } catch (error) {
      orca.log("notification panel post failed: " + error.message);
    }
    if (!currentSettings.webhookUrl) return;
    try {
      await sendFeishuMessage(
        currentSettings.webhookUrl,
        formatCompletionMessage(session, at)
      );
      orca.log("completion notification sent: " + session.agent + ":" + session.id);
    } catch (error) {
      const message = "飞书通知发送失败：" + (error.message || error);
      orca.log(message);
      try {
        orca.panels.post("notifications.error", {
          sessionId: session.id,
          message
        });
      } catch {}
    }
  }

  async function notifyCompletedSessions(sessions) {
    const currentSettings = await getSettings();
    const currentState = await ensureState();
    const isInitialSnapshot = freshSnapshot;
    freshSnapshot = false;
    let changed = false;
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session?.id || !session.agent) continue;
      const key = session.agent + ":" + session.id;
      const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
      const status = session.status || "done";
      const previous = currentState[key];
      const updatedAt = Number(session.updatedAt) || Date.now();
      const completedUnread = status === "done" && session.unread === true;

      if (!previous) {
        const lastActivity = Number(session.lastReplyAt) || Number(session.updatedAt) || 0;
        const shouldNotify = !isInitialSnapshot && currentSettings.enabled &&
          completedUnread && lastActivity >= startedAt;
        if (shouldNotify && await isUnreadNow(session)) {
          await sendAlert(session, currentSettings);
        }
        currentState[key] = {
          status,
          replyCount,
          notifiedReplyCount: replyCount,
          updatedAt
        };
        changed = true;
        continue;
      }

      const notifiedReplyCount = Number.isSafeInteger(previous.notifiedReplyCount)
        ? previous.notifiedReplyCount
        : Number.isSafeInteger(previous.replyCount)
          ? previous.replyCount
          : 0;
      const newReply = replyCount > notifiedReplyCount;
      const becameDone = previous.status !== "done" && status === "done" &&
        replyCount > 0 && replyCount > notifiedReplyCount;
      let nextNotified = notifiedReplyCount;
      let shouldNotify = currentSettings.enabled && completedUnread &&
        (newReply || becameDone);

      if (shouldNotify && !(await isUnreadNow(session))) {
        shouldNotify = false;
        nextNotified = Math.max(nextNotified, replyCount);
      }
      if (!currentSettings.enabled && completedUnread) {
        nextNotified = Math.max(nextNotified, replyCount);
      }
      if (shouldNotify) {
        await sendAlert(session, currentSettings);
        nextNotified = Math.max(nextNotified, replyCount);
      }
      if (status === "done" && session.unread !== true) {
        nextNotified = Math.max(nextNotified, replyCount);
      }

      const nextState = {
        status,
        replyCount,
        notifiedReplyCount: nextNotified,
        updatedAt
      };
      if (previous.status !== status ||
          previous.replyCount !== replyCount ||
          previous.notifiedReplyCount !== nextNotified ||
          previous.updatedAt !== updatedAt) {
        currentState[key] = nextState;
        changed = true;
      }
    }
    if (!changed) return;
    pruneState();
    await persistState();
  }

  async function drain() {
    if (running) return;
    running = true;
    try {
      while (pendingSessions !== null && !disposed) {
        const snapshot = pendingSessions;
        pendingSessions = null;
        try {
          await notifyCompletedSessions(snapshot);
        } catch (error) {
          orca.log("notification check failed: " + error.message);
        }
      }
    } finally {
      running = false;
    }
  }

  function scheduleCheck(sessions) {
    pendingSessions = (Array.isArray(sessions) ? sessions : []).map(session => ({ ...session }));
    queue = queue.then(drain, drain);
    return queue;
  }

  async function testWebhook(input) {
    const current = await getSettings();
    const webhookUrl = input && typeof input.webhookUrl === "string"
      ? normalizeWebhookUrl(input.webhookUrl)
      : current.webhookUrl;
    if (!webhookUrl) throw new Error("请先填写飞书 Webhook 地址");
    const text = "🔔 RPI Sessions 测试消息\n时间：" +
      new Date().toLocaleString("zh-CN", { hour12: false });
    await sendFeishuMessage(webhookUrl, text);
    return { ok: true };
  }

  return {
    getSettings,
    saveSettings,
    testWebhook,
    scheduleCheck,
    dispose() {
      disposed = true;
    }
  };
}
