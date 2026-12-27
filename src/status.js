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
