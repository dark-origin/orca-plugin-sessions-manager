export const UNREAD_STATUSES = new Set(["done", "waiting", "failed"]);

export function norm(path) {
  return path ? path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() : "";
}

export function normalizeRuntimeStatus(value) {
  const text = String(value || "").toLowerCase();
  if (/(failure|failed|error|crash|abort|cancelled|canceled|stopped|terminated|exited|exit)/.test(text)) {
    return "failed";
  }
  if (/(success|completed|complete|done|finished)/.test(text)) return "done";
  if (/(permission|approval|waiting|blocked|paused|asking|ask|question|input)/.test(text)) return "waiting";
  if (/(working|running|thinking|busy|active)/.test(text)) return "working";
  return "done";
}

export function statusFromTerminalTitle(title) {
  const value = String(title || "").trim();
  if (!value) return null;
  if (/^(?:[⠀-⣿]|⏳|⌛|✻|✳)/.test(value)) return "working";
  if (/^(?:⚠|❓|❔)/.test(value)) return "waiting";
  return null;
}

export function isMeaningfulUserText(text) {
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

export function resolveReadState(value, session = {}) {
  if (value && typeof value === "object") {
    if (Number.isSafeInteger(value.replyCount)) {
      return {
        readReplyCount: Math.max(0, value.replyCount),
        readStatus: value.status ? normalizeRuntimeStatus(value.status) : "done"
      };
    }
    return { readReplyCount: 0, readStatus: null };
  }
  const readAt = Number(value);
  if (!Number.isFinite(readAt) || readAt <= 0) {
    return { readReplyCount: 0, readStatus: null };
  }
  const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
  const lastReplyAt = Number(session.lastReplyAt) || 0;
  return {
    readReplyCount: lastReplyAt > 0 && lastReplyAt <= readAt ? replyCount : 0,
    readStatus: "done"
  };
}

export function isUnreadState(session) {
  if (session?.status === "waiting") return true;
  if (!session || !UNREAD_STATUSES.has(session.status)) return false;
  if (session.readReplyCount === null) return false;
  const replyCount = Number.isSafeInteger(session.replyCount) ? session.replyCount : 0;
  const readReplyCount = Number.isSafeInteger(session.readReplyCount)
    ? session.readReplyCount
    : 0;
  const neverReadNeedsAttention = session.readStatus == null &&
    (session.status === "waiting" || session.status === "failed");
  const statusChanged = session.readStatus != null && session.readStatus !== session.status;
  return replyCount > readReplyCount || statusChanged || neverReadNeedsAttention;
}
