// Read-only helpers over ~/.kiro/sessions/<workspace-hash>/sess_<uuid>/
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const ROOT = process.env.KIRO_SESSIONS_DIR || path.join(os.homedir(), ".kiro", "sessions");
const TEXT_MAX = 2000; // per user/assistant message
const TOOL_MAX = 500; // per tool call/result, which can be large blobs

function dirsIn(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return [];
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// Every known session: { id, dir, meta }. Paths only ever come from readdir, never from caller input.
function discover() {
  const found = [];
  for (const hash of dirsIn(ROOT)) {
    for (const name of dirsIn(path.join(ROOT, hash))) {
      if (!name.startsWith("sess_")) continue; // skips .index and anything else
      const dir = path.join(ROOT, hash, name);
      const meta = readJson(path.join(dir, "session.json"));
      if (!meta || typeof meta !== "object") continue;
      found.push({ id: typeof meta.id === "string" ? meta.id : name, dir, meta });
    }
  }
  const time = (s) => Date.parse(s.meta.lastModifiedAt || s.meta.createdAt || "") || 0;
  return found.sort((a, b) => time(b) - time(a));
}

function summary(s) {
  const m = s.meta;
  return {
    id: s.id,
    title: m.title ?? null,
    status: m.status ?? null,
    agentMode: m.agentMode ?? null,
    modelId: m.modelId ?? null,
    workspacePaths: Array.isArray(m.workspacePaths) ? m.workspacePaths : [],
    createdAt: m.createdAt ?? null,
    lastModifiedAt: m.lastModifiedAt ?? null,
  };
}

const clamp = (n, def) => Math.min(50, Math.max(1, Number.isInteger(n) ? n : def));

export function listSessions({ workspaceFilter, limit } = {}) {
  let all = discover();
  if (workspaceFilter) {
    const needle = workspaceFilter.toLowerCase();
    all = all.filter((s) => summary(s).workspacePaths.some((p) => String(p).toLowerCase().includes(needle)));
  }
  return { total: all.length, sessions: all.slice(0, clamp(limit, 10)).map(summary) };
}

function clip(text, max) {
  const s = typeof text === "string" ? text : text == null ? "" : JSON.stringify(text);
  return s.length > max ? s.slice(0, max) + ` …[truncated ${s.length - max} chars]` : s;
}

// Kiro 1.6.8 lines are { id, timestamp, payload: { type, ... } }. Keep conversation content, drop bookkeeping events.
function parseLine(line) {
  const { id, timestamp, payload: p } = line;
  if (!p || typeof p !== "object") return null;
  switch (p.type) {
    case "user":
    case "assistant":
      // Kiro stores hidden reasoning as assistant lines whose content is "..."; skip those and blanks.
      if (typeof p.content === "string" && (p.content.trim() === "" || p.content.trim() === "...")) return null;
      return { id, timestamp, role: p.type, text: clip(p.content, TEXT_MAX) };
    case "agent_note":
      return { id, timestamp, role: p.type, text: clip(p.content, TEXT_MAX) };
    case "tool_call":
      return { id, timestamp, role: "tool_call", text: clip(`${p.toolName ?? "tool"} ${JSON.stringify(p.args ?? {})}`, TOOL_MAX) };
    case "tool_result": {
      const label = [p.kind, p.success === false ? "failed" : null].filter(Boolean).join(", ");
      return { id, timestamp, role: "tool_result", text: clip((label ? `[${label}] ` : "") + (p.content ?? ""), TOOL_MAX) };
    }
    case "pending_interaction":
      return { id, timestamp, role: "pending_interaction", text: clip(p.question ?? "", TOOL_MAX) };
    default:
      return null;
  }
}

export function readSession({ sessionId, limit } = {}) {
  const s = discover().find((x) => x.id === sessionId);
  if (!s) return { error: "unknown sessionId" };
  let raw = "";
  try {
    raw = fs.readFileSync(path.join(s.dir, "messages.jsonl"), "utf8");
  } catch {}
  const messages = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      malformed++;
      continue;
    }
    const m = obj && typeof obj === "object" ? parseLine(obj) : null;
    if (m) messages.push(m);
  }
  const n = clamp(limit, 10);
  return { session: summary(s), messageCount: messages.length, malformedLines: malformed, messages: messages.slice(-n) };
}
