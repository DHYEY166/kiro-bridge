// Read-only access to <workspace>/.kiro/{specs,steering,hooks} for known Kiro workspaces only.
import fs from "node:fs";
import path from "node:path";
import { listSessions } from "./sessions.mjs";
import { ideHealth } from "./ide-client.mjs";

const SUBDIRS = ["specs", "steering", "hooks"];
const MAX_BYTES = 50 * 1024;
const MAX_FILES = 500;
const MAX_DEPTH = 8;

const real = (p) => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

// true if p is root or strictly below it
const within = (p, root) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

// Allowed roots: workspaces open in Kiro IDE (if reachable) + workspaces of the 50 newest sessions. Real paths.
async function allowedRoots() {
  const h = await ideHealth();
  const open = !h.error && Array.isArray(h.body?.workspaces) ? h.body.workspaces : [];
  const fromSessions = listSessions({ limit: 50 }).sessions.flatMap((s) => s.workspacePaths);
  const roots = [];
  for (const p of [...open, ...fromSessions]) {
    const r = typeof p === "string" ? real(p) : null;
    if (r && !roots.includes(r)) roots.push(r);
  }
  const openReal = open.map((p) => real(p)).filter(Boolean);
  return { roots, defaultRoot: openReal[0] || fromSessions.map((p) => real(p)).find(Boolean) || null };
}

async function pickWorkspace(workspacePath) {
  const { roots, defaultRoot } = await allowedRoots();
  const wanted = workspacePath ? real(path.resolve(workspacePath)) : defaultRoot;
  if (!wanted || !roots.includes(wanted)) {
    return { error: "workspacePath is not a known Kiro workspace", allowedWorkspaces: roots };
  }
  return { workspace: wanted };
}

// Real paths of the .kiro subdirs that exist and really live inside <workspace>/.kiro.
function kiroDirs(workspace) {
  const kiro = real(path.join(workspace, ".kiro"));
  if (!kiro || !within(kiro, workspace)) return [];
  return SUBDIRS.map((d) => real(path.join(kiro, d)))
    .filter((d) => d && within(d, kiro) && fs.statSync(d).isDirectory())
    .map((d) => ({ dir: d, name: path.basename(d) }));
}

export async function listKiroFiles({ workspacePath } = {}) {
  const w = await pickWorkspace(workspacePath);
  if (w.error) return w;
  const files = [];
  let truncated = false;
  const walk = (dir, rel, depth) => {
    if (depth > MAX_DEPTH) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      if (files.length >= MAX_FILES) {
        truncated = true;
        return;
      }
      const full = real(path.join(dir, e.name)); // resolves symlinks; skip anything escaping dir
      if (!full || !within(full, dir)) continue;
      const st = fs.statSync(full);
      const r = rel + "/" + e.name;
      if (st.isDirectory()) walk(full, r, depth + 1);
      else if (st.isFile()) files.push({ path: r, size: st.size, mtime: st.mtime.toISOString() });
    }
  };
  const dirs = kiroDirs(w.workspace);
  for (const { dir, name } of dirs) walk(dir, name, 0);
  return { workspace: w.workspace, dirs: dirs.map((d) => ".kiro/" + d.name), count: files.length, truncated, files };
}

export async function readKiroFile({ workspacePath, relativePath } = {}) {
  const w = await pickWorkspace(workspacePath);
  if (w.error) return w;
  if (typeof relativePath !== "string" || !relativePath.trim()) return { error: "relativePath is required" };
  if (path.isAbsolute(relativePath)) return { error: "relativePath must be relative to <workspace>/.kiro" };
  const kiro = path.join(w.workspace, ".kiro");
  const target = real(path.resolve(kiro, relativePath)); // resolves .. and symlinks
  const ok = target && kiroDirs(w.workspace).some(({ dir }) => within(target, dir) && target !== dir);
  if (!ok) return { error: "relativePath must point to a file inside .kiro/specs, .kiro/steering, or .kiro/hooks" };
  const st = fs.statSync(target);
  if (!st.isFile()) return { error: "not a file" };
  const fd = fs.openSync(target, "r");
  const buf = Buffer.alloc(Math.min(st.size, MAX_BYTES));
  try {
    fs.readSync(fd, buf, 0, buf.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return {
    workspace: w.workspace,
    path: path.relative(kiro, target),
    size: st.size,
    mtime: st.mtime.toISOString(),
    truncated: st.size > MAX_BYTES,
    content: buf.toString("utf8"),
  };
}
