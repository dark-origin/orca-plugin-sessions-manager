import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { norm } from "./status.js";

const runOrcaCli = promisify(execFile);

function orcaCliPath() {
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return "orca";
  const cliPath = localAppData + "\\Programs\\orca\\resources\\bin\\orca.exe";
  return fs.existsSync(cliPath) ? cliPath : "orca";
}

export function resolveMovedCwd(cwd, workspaces) {
  if (!cwd) return cwd;
  if (fs.existsSync(cwd)) return cwd;
  const oldName = path.basename(cwd).toLowerCase();
  const candidates = workspaces.filter(workspace =>
    workspace.path && fs.existsSync(workspace.path) &&
    path.basename(workspace.path).toLowerCase() === oldName
  );
  if (candidates.length === 1) return candidates[0].path;

  const oldSegments = norm(cwd).split("/").filter(Boolean);
  let best = null;
  let bestScore = 0;
  let ties = 0;
  for (const workspace of workspaces) {
    if (!workspace.path || !fs.existsSync(workspace.path)) continue;
    const newSegments = norm(workspace.path).split("/").filter(Boolean);
    let score = 0;
    while (score < oldSegments.length && score < newSegments.length &&
      oldSegments[oldSegments.length - 1 - score] === newSegments[newSegments.length - 1 - score]) {
      score++;
    }
    if (score > bestScore) {
      best = workspace;
      bestScore = score;
      ties = 1;
    } else if (score === bestScore) {
      ties++;
    }
  }
  return bestScore > 0 && ties === 1 ? best.path : cwd;
}

function collectTerminalPanes(value, output = []) {
  if (!value || typeof value !== "object") return output;
  if (Array.isArray(value)) {
    for (const child of value) collectTerminalPanes(child, output);
    return output;
  }
  if (value.type === "terminal" && value.handle) output.push(value);
  for (const child of [value.panes, value.children, ...(value.tabs || [])]) {
    collectTerminalPanes(child, output);
  }
  return output;
}

export function findActiveTerminalPane(layout) {
  const root = layout?.root;
  if (root?.type !== "group" || !Array.isArray(root.tabs)) return null;
  const tab = root.tabs.find(item => item.tabId === root.activeTabId);
  if (!tab) return null;
  const panes = collectTerminalPanes(tab.panes);
  return panes.find(item => tab.activeLeafId && item.leafId === tab.activeLeafId) ||
    panes.find(item => item.active === true) ||
    (panes.length === 1 ? panes[0] : null);
}

export function isActiveTerminalPane(layout, terminalId) {
  const pane = findActiveTerminalPane(layout);
  return Boolean(pane && pane.handle === terminalId);
}

export async function readTerminalLayout(workspaceId, report, workspacePath) {
  try {
    const { stdout } = await runOrcaCli(orcaCliPath(), [
      "terminal", "list", "--worktree", workspaceId,
      "--include-visual-layouts", "--json"
    ], { windowsHide: true, timeout: 5000 });
    const parsed = JSON.parse(stdout);
    const layouts = parsed?.result?.visualLayouts;
    if (!Array.isArray(layouts) || !layouts.length) return null;
    const normalizedPath = workspacePath ? norm(workspacePath) : "";
    return layouts.find(layout => layout.worktreeId === workspaceId) ||
      layouts.find(layout => normalizedPath && norm(layout.worktreePath) === normalizedPath) ||
      (layouts.length === 1 ? layouts[0] : null);
  } catch (error) {
    report("terminal visual layout 读取失败", { workspaceId, error: error.message });
    return null;
  }
}
