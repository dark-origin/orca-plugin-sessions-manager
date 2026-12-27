import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export function watchSessionFiles(onChange, intervalMs = 5000) {
  const roots = [
    path.join(os.homedir(), ".rpi", "sessions"),
    path.join(os.homedir(), ".codex", "sessions"),
    path.join(os.homedir(), ".codex", "session_index.jsonl")
  ].filter(root => fs.existsSync(root));
  const watchers = [];
  let debounceTimer = null;
  let pollTimer = null;
  let snapshot = "";
  let closed = false;

  function notify(reason) {
    if (closed) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      onChange({ at: Date.now(), reason });
    }, 250);
  }

  function collectRoot(root, files = [], depth = 0) {
    let stat;
    try {
      stat = fs.statSync(root);
    } catch {
      return files;
    }
    if (!stat.isDirectory()) {
      if (root.endsWith(".jsonl")) files.push(root + ":" + stat.size + ":" + stat.mtimeMs);
      return files;
    }
    const dir = root;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return files;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        collectRoot(fullPath, files, depth + 1);
      } else if (entry.name.endsWith(".jsonl") && !entry.name.includes(".lock")) {
        try {
          const stat = fs.statSync(fullPath);
          files.push(fullPath + ":" + stat.size + ":" + stat.mtimeMs);
        } catch {}
      }
    }
    return files;
  }

  function poll(reason) {
    if (closed) return;
    const next = roots.map(root => collectRoot(root)).flat().sort().join("\n");
    if (next !== snapshot) {
      snapshot = next;
      notify(reason || "session-files");
    }
  }

  for (const root of roots) {
    try {
      const stat = fs.statSync(root);
      if (stat.isDirectory()) {
        watchers.push(fs.watch(root, { recursive: true }, () => notify("fs-watch")));
      } else if (root.endsWith(".jsonl")) {
        watchers.push(fs.watch(root, () => notify("fs-watch")));
      }
    } catch {}
  }

  poll("initial");
  pollTimer = setInterval(() => poll("poll"), intervalMs);

  return function close() {
    closed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    if (pollTimer) clearInterval(pollTimer);
    for (const watcher of watchers.splice(0)) watcher.close();
  };
}
