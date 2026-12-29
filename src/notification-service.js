import fs from "node:fs";
import {
  isUnreadState,
  normalizeRuntimeStatus,
  resolveReadState
} from "./status.js";

const SETTINGS_KEY = "notify:settings";
const STATE_KEY = "notify:state";
const DEFAULT_WEBHOOK_URL =
  "https://open.feishu.cn/open-apis/bot/v2/hook/59b1af64-3413-4785-9635-0402951ed380";
const DEFAULT_VOLUME = 0.7;
const MAX_STATE_ENTRIES = 4000;
const WEBHOOK_TIMEOUT_MS = 8000;
const CLAIM_SETTLE_MS = 120;
const MAX_CARD_MESSAGE_LENGTH = 4000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_UPLOAD_TIMEOUT_MS = 15000;
const FEISHU_API_BASE = "https://open.feishu.cn/open-apis";
const NOTIFIABLE_STATUSES = new Set(["done", "waiting", "failed"]);

const DEFAULT_NOTIFICATION_SETTINGS = Object.freeze({
  enabled: true,
  volume: DEFAULT_VOLUME,
  webhookUrl: DEFAULT_WEBHOOK_URL,
  feishuAppId: "",
  feishuAppSecret: ""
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
  if (typeof source.feishuAppId === "string") settings.feishuAppId = source.feishuAppId.trim();
  if (typeof source.feishuAppSecret === "string") {
    settings.feishuAppSecret = source.feishuAppSecret.trim();
  }
  return settings;
}

function truncateText(value, maxLength) {
  const text = String(value || "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1) + "…";
}

function cardMarkdown(value, maxLength = MAX_CARD_MESSAGE_LENGTH) {
  const text = String(value || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text.length <= maxLength) return text;
  return text.slice(0, maxLength - 1) + "…";
}

function formatLocalTime(at) {
  return new Date(at || Date.now()).toLocaleString("zh-CN", { hour12: false });
}

function notificationStatus(session) {
  return normalizeRuntimeStatus(session?.status || "done");
}

function statusCardMeta(status, unread) {
  if (status === "waiting") {
    return {
      title: "⏳ 任务等待中",
      template: "orange",
      label: "等待中",
      hint: "任务正在等待确认或输入，请打开会话继续处理。",
      replyTitle: "🤖 最近回复",
      replyFallback: "（任务正在等待确认或输入）"
    };
  }
  if (status === "failed") {
    return {
      title: "❌ 任务执行失败",
      template: "red",
      label: "失败",
      hint: "任务执行失败，请打开会话查看终端日志。",
      replyTitle: "🤖 最近回复",
      replyFallback: "（任务执行失败，请查看终端日志）"
    };
  }
  return {
    title: unread ? "✅ 任务已完成（未读）" : "✅ 任务已完成",
    template: "green",
    label: "已完成",
    hint: null,
    replyTitle: "🤖 最终回复",
    replyFallback: "（本次会话没有可展示的模型回复）"
  };
}

function plainTextDiv(content) {
  return {
    tag: "div",
    text: { tag: "plain_text", content }
  };
}

function markdownBlock(title, content) {
  return {
    tag: "markdown",
    content: "**" + title + "**\n\n" + content
  };
}

function extractCardImageUrls(session) {
  const urls = [];
  const add = value => {
    if (typeof value !== "string" || !/^https?:\/\//i.test(value.trim())) return;
    const url = value.trim();
    if (!urls.includes(url)) urls.push(url);
  };
  const userUrls = Array.isArray(session.lastUserImageUrls)
    ? session.lastUserImageUrls
    : [];
  for (const url of userUrls) add(url);
  if (!userUrls.length) {
    for (const url of Array.isArray(session.imageUrls) ? session.imageUrls : []) add(url);
  }
  add(session.imageUrl);
  const text = [session.lastUserMessageFull, session.lastUserMessage,
    session.firstMessage].filter(Boolean).join("\n");
  const pattern = /!\[[^\]]*\]\(([^)\s]+)(?:\s+["'][^"']*["'])?\)/g;
  let match;
  while ((match = pattern.exec(text)) !== null) add(match[1]);
  return urls;
}

export function buildCompletionCard(session, at, imageKey, imageHint) {
  const status = notificationStatus(session);
  const meta = statusCardMeta(status, session.unread === true);
  const title = truncateText(session.title || session.id, 120);
  const agent = session.agent === "rpi" ? "RPI" : "Codex";
  const cwd = truncateText(session.cwd || "-", 300);
  const time = formatLocalTime(at);
  const userMessage = cardMarkdown(session.lastUserMessageFull ||
    session.lastUserMessage || session.firstMessage);
  const assistantMessage = cardMarkdown(session.lastAssistantMessage ||
    session.lastMessage);
  const imageUrls = extractCardImageUrls(session);
  const header = {
    title: { tag: "plain_text", content: meta.title },
    template: meta.template
  };
  header.subtitle = { tag: "plain_text", content: agent + " · " + time };
  const elements = [
    plainTextDiv("会话：" + title),
    plainTextDiv("智能体：" + agent + "    时间：" + time),
    plainTextDiv("路径：" + cwd),
    plainTextDiv("状态：" + meta.label),
    { tag: "hr" }
  ];
  if (meta.hint) {
    elements.push(markdownBlock("状态说明", meta.hint));
  }
  if (userMessage) {
    elements.push(
      markdownBlock("👤 用户消息", userMessage)
    );
  }
  if (imageKey) {
    elements.push({
      tag: "img",
      img_key: imageKey,
      alt: { tag: "plain_text", content: "用户消息中的图片" }
    });
  } else if (imageUrls.length) {
    elements.push({
      tag: "markdown",
      content: "**图片**\n[查看原图](" + imageUrls[0] + ")"
    });
  } else if (session.hasImage) {
    elements.push({
      tag: "markdown",
      content: "**图片**\n" + (imageHint ||
        "检测到图片，配置飞书应用凭证后可直接嵌入卡片。")
    });
  }
  elements.push({ tag: "hr" });
  elements.push(markdownBlock(meta.replyTitle, assistantMessage || meta.replyFallback));
  elements.push({
    tag: "markdown",
    content: "---\n<font color='grey'>会话 ID：" + String(session.id || "-") + "</font>"
  });
  return {
    schema: "2.0",
    config: { width_mode: "fill", update_multi: true },
    header,
    body: { elements }
  };
}

export function buildTestCard(at) {
  return {
    schema: "2.0",
    config: { width_mode: "fill", update_multi: true },
    header: {
      title: { tag: "plain_text", content: "🔔 RPI Sessions 测试消息" },
      template: "blue"
    },
    body: {
      elements: [
        {
          tag: "markdown",
          content: "通知配置正常，任务完成时将推送卡片消息。\n\n**时间**\n" +
            formatLocalTime(at)
        }
      ]
    }
  };
}

function notificationEventKey(session, status) {
  const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
  const lastReplyAt = Number(session.lastReplyAt) || Number(session.lastAssistantAt) || 0;
  return status + ":" + replyCount + ":" + lastReplyAt;
}

async function postFeishuPayload(webhookUrl, payload, fetchImpl = fetch) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
  try {
    const response = await fetchImpl(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify(payload),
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

export async function sendFeishuCard(webhookUrl, card, fetchImpl = fetch) {
  return postFeishuPayload(webhookUrl, {
    msg_type: "interactive",
    card
  }, fetchImpl);
}

function imageUploadCandidate(session) {
  if (typeof session.imageUrl === "string" && /^https?:\/\//i.test(session.imageUrl)) {
    return { kind: "url", value: session.imageUrl };
  }
  const userUrls = Array.isArray(session.lastUserImageUrls) ? session.lastUserImageUrls : [];
  const urls = userUrls.length
    ? userUrls
    : Array.isArray(session.imageUrls)
      ? session.imageUrls
      : [];
  const remote = urls.find(url => /^https?:\/\//i.test(url));
  if (remote) return { kind: "url", value: remote };
  const dataUrl = session.lastUserImageDataUrl || session.imageDataUrl;
  if (typeof dataUrl === "string" && /^data:image\//i.test(dataUrl)) {
    return { kind: "data", value: dataUrl };
  }
  const userPaths = Array.isArray(session.lastUserImagePaths) ? session.lastUserImagePaths : [];
  const paths = userPaths.length
    ? userPaths
    : Array.isArray(session.imagePaths)
      ? session.imagePaths
      : [];
  for (const filePath of paths) {
    if (typeof filePath === "string" && filePath && fs.existsSync(filePath)) {
      return { kind: "path", value: filePath };
    }
  }
  if (typeof session.imagePath === "string" && session.imagePath && fs.existsSync(session.imagePath)) {
    return { kind: "path", value: session.imagePath };
  }
  return null;
}

async function readImageBytes(candidate, fetchImpl) {
  if (candidate.kind === "path") {
    const bytes = await fs.promises.readFile(candidate.value);
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return null;
    return bytes;
  }
  if (candidate.kind === "data") {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/i.exec(candidate.value);
    if (!match) return null;
    const bytes = Buffer.from(match[2], "base64");
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return null;
    return bytes;
  }
  if (candidate.kind === "url") {
    const response = await fetchImpl(candidate.value, { method: "GET" });
    if (!response.ok) throw new Error("图片下载失败 HTTP " + response.status);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_IMAGE_BYTES) return null;
    return bytes;
  }
  return null;
}

function imageExtension(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return "png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "jpg";
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return "gif";
  if (bytes[0] === 0x52 && bytes[1] === 0x49) return "webp";
  return "png";
}

function formUploadBody(bytes, filename) {
  if (typeof FormData !== "function" || typeof Blob !== "function") return null;
  const form = new FormData();
  form.append("image_type", "message");
  form.append("image", new Blob([bytes]), filename);
  return form;
}

async function uploadFeishuImage(session, settings, fetchImpl = fetch) {
  if (!settings.feishuAppId || !settings.feishuAppSecret) return null;
  const candidate = imageUploadCandidate(session);
  if (!candidate) return null;
  let bytes;
  try {
    bytes = await readImageBytes(candidate, fetchImpl);
  } catch (error) {
    throw new Error("读取待发送图片失败：" + error.message);
  }
  if (!bytes) return null;
  const tokenController = new AbortController();
  const tokenTimeout = setTimeout(() => tokenController.abort(), IMAGE_UPLOAD_TIMEOUT_MS);
  try {
    const tokenResponse = await fetchImpl(
      FEISHU_API_BASE + "/auth/v3/tenant_access_token/internal",
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          app_id: settings.feishuAppId,
          app_secret: settings.feishuAppSecret
        }),
        signal: tokenController.signal
      }
    );
    const tokenBody = await tokenResponse.json();
    if (!tokenResponse.ok || Number(tokenBody?.code) !== 0 || !tokenBody?.tenant_access_token) {
      throw new Error("获取飞书访问凭证失败：" + (tokenBody?.msg || tokenResponse.status));
    }
    const body = formUploadBody(bytes, "session-image." + imageExtension(bytes));
    if (!body) return null;
    const uploadController = new AbortController();
    const uploadTimeout = setTimeout(() => uploadController.abort(), IMAGE_UPLOAD_TIMEOUT_MS);
    try {
      const uploadResponse = await fetchImpl(FEISHU_API_BASE + "/im/v1/images", {
        method: "POST",
        headers: { Authorization: "Bearer " + tokenBody.tenant_access_token },
        body,
        signal: uploadController.signal
      });
      const uploadBody = await uploadResponse.json();
      if (!uploadResponse.ok || Number(uploadBody?.code) !== 0 || !uploadBody?.data?.image_key) {
        throw new Error("飞书图片上传失败：" + (uploadBody?.msg || uploadResponse.status));
      }
      return uploadBody.data.image_key;
    } finally {
      clearTimeout(uploadTimeout);
    }
  } catch (error) {
    if (error?.name === "AbortError") throw new Error("飞书图片上传超时");
    throw error;
  } finally {
    clearTimeout(tokenTimeout);
  }
}

export function createNotificationService(orca, options = {}) {
  const startedAt = Number(options.startedAt) || Date.now();
  const instanceId = Date.now().toString(36) + "-" +
    Math.random().toString(36).slice(2, 10);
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
      if (typeof input.feishuAppId === "string") next.feishuAppId = input.feishuAppId.trim();
      if (typeof input.feishuAppSecret === "string") {
        next.feishuAppSecret = input.feishuAppSecret.trim();
      }
    }
    await orca.storage.set(SETTINGS_KEY, next);
    settings = next;
    return { ...next };
  }

  async function ensureState() {
    if (state) return state;
    const stored = await readStoredState();
    state = stored && typeof stored === "object" ? { ...stored } : {};
    return state;
  }

  async function persistState() {
    if (!state) return false;
    try {
      await orca.storage.set(STATE_KEY, { ...state });
      return true;
    } catch (error) {
      orca.log("notification state save failed: " + error.message);
      return false;
    }
  }

  async function readStoredState() {
    try {
      const stored = await orca.storage.get(STATE_KEY);
      return stored && typeof stored === "object" ? stored : {};
    } catch (error) {
      orca.log("notification state read failed: " + error.message);
      return null;
    }
  }

  function wait(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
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
      const readState = resolveReadState(stored, session);
      return isUnreadState({
        status: notificationStatus(session),
        replyCount: Number.isSafeInteger(session.replyCount) ? session.replyCount : 0,
        readReplyCount: readState.readReplyCount,
        readStatus: readState.readStatus
      });
    } catch {
      return session.unread === true;
    }
  }

  async function sendAlert(session, currentSettings, eventKey) {
    const at = Date.now();
    const status = notificationStatus(session);
    try {
      orca.panels.post("notifications.alert", {
        sessionId: session.id,
        agent: session.agent,
        title: session.title || session.id,
        status,
        volume: currentSettings.volume,
        at
      });
    } catch (error) {
      orca.log("notification panel post failed: " + error.message);
    }
    if (!currentSettings.webhookUrl) return;
    try {
      let imageKey = null;
      let imageHint = null;
      if (session.hasImage) {
        if (!currentSettings.feishuAppId || !currentSettings.feishuAppSecret) {
          imageHint = "检测到图片，配置飞书应用凭证后可直接嵌入卡片。";
        } else {
          try {
            imageKey = await uploadFeishuImage(session, currentSettings);
            if (!imageKey) {
              imageHint = "检测到图片，但当前会话没有可读取的图片源。";
            }
          } catch (error) {
            orca.log("feishu image upload skipped: " + (error.message || error));
            imageHint = "图片上传失败，已跳过图片。";
          }
        }
      }
      await sendFeishuCard(
        currentSettings.webhookUrl,
        buildCompletionCard(session, at, imageKey, imageHint)
      );
      orca.log("status notification sent: " + session.agent + ":" + session.id +
        " status=" + status +
        (eventKey ? " event=" + eventKey : ""));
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

  async function notifySessionStatuses(sessions) {
    const currentSettings = await getSettings();
    const storedState = await readStoredState();
    if (storedState) state = { ...storedState };
    const currentState = await ensureState();
    const isInitialSnapshot = freshSnapshot;
    freshSnapshot = false;
    let changed = false;
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session?.id || !session.agent) continue;
      const key = session.agent + ":" + session.id;
      const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
      const status = notificationStatus(session);
      const previous = currentState[key];
      const updatedAt = Number(session.updatedAt) || Date.now();
      const notifiable = NOTIFIABLE_STATUSES.has(status);
      const eventKey = notificationEventKey(session, status);
      const previousStatus = previous?.status || null;
      const previousEvent = typeof previous?.notifiedEvent === "string"
        ? previous.notifiedEvent
        : null;
      const notifiedReplyCount = Number.isSafeInteger(previous?.notifiedReplyCount)
        ? previous.notifiedReplyCount
        : Number.isSafeInteger(previous?.replyCount)
          ? previous.replyCount
          : 0;
      let shouldNotify = false;

      if (!previous) {
        const lastActivity = Number(session.lastReplyAt) || Number(session.updatedAt) || 0;
        shouldNotify = !isInitialSnapshot && currentSettings.enabled &&
          notifiable && lastActivity >= startedAt;
      } else {
        if (!isInitialSnapshot && currentSettings.enabled && notifiable) {
          const becameDone = previousStatus !== status;
          const eventAlreadyHandled = previousEvent === eventKey ||
            (previousEvent === null && previousStatus === status &&
              replyCount <= notifiedReplyCount);
          shouldNotify = becameDone && !eventAlreadyHandled;
        }
      }

      if (shouldNotify && status === "done" && !(await isUnreadNow(session))) {
        shouldNotify = false;
      }

      let nextNotifiedEvent = previousEvent;
      let nextNotifiedReplyCount = notifiedReplyCount;
      if (isInitialSnapshot) {
        nextNotifiedEvent = eventKey;
        nextNotifiedReplyCount = Math.max(notifiedReplyCount, replyCount);
      } else if (!previous) {
        nextNotifiedEvent = eventKey;
        nextNotifiedReplyCount = replyCount;
      } else if (!nextNotifiedEvent) {
        nextNotifiedEvent = eventKey;
        nextNotifiedReplyCount = Math.max(notifiedReplyCount, replyCount);
      } else if (shouldNotify) {
        nextNotifiedEvent = eventKey;
      }

      const nextState = {
        status,
        replyCount,
        notifiedReplyCount: nextNotifiedReplyCount,
        notifiedEvent: nextNotifiedEvent,
        notifiedOwner: shouldNotify ? instanceId : previous?.notifiedOwner || null,
        notifiedAt: shouldNotify ? Date.now() : previous?.notifiedAt || null,
        updatedAt
      };
      if (!previous ||
          previous.status !== nextState.status ||
          previous.replyCount !== nextState.replyCount ||
          previous.notifiedReplyCount !== nextState.notifiedReplyCount ||
          previous.notifiedEvent !== nextState.notifiedEvent ||
          previous.notifiedOwner !== nextState.notifiedOwner ||
          previous.notifiedAt !== nextState.notifiedAt ||
          previous.updatedAt !== nextState.updatedAt) {
        currentState[key] = nextState;
        changed = true;
      }
      if (shouldNotify) {
        const persisted = await persistState();
        if (!persisted) continue;
        changed = false;
        await wait(CLAIM_SETTLE_MS);
        const stored = await readStoredState();
        const storedEntry = stored?.[key];
        const ownsClaim = storedEntry?.notifiedEvent === eventKey &&
          storedEntry?.notifiedOwner === instanceId;
        if (storedEntry && !ownsClaim) {
          currentState[key] = storedEntry;
        }
        if (ownsClaim && !disposed) {
          await sendAlert(session, currentSettings, eventKey);
        }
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
          await notifySessionStatuses(snapshot);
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
    await sendFeishuCard(webhookUrl, buildTestCard(Date.now()));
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
