// Spawns src/server.mjs on an ephemeral port with a random token and exercises auth + MCP over HTTP.
// Slice 2 also runs the real extension.js against a mocked vscode, plus checks for an unreachable extension.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const token = crypto.randomBytes(24).toString("hex");
const extToken = crypto.randomBytes(32).toString("hex");

// ---- Hermetic fixture: fake Kiro sessions dir, so tests never read the real ~/.kiro/sessions ----
const sessionsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiro-bridge-sessions-")));
const demoWs = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiro-bridge-ws-"))), "demo-project");
fs.mkdirSync(demoWs);
function addSession(id, lastModifiedAt, lines) {
  const dir = path.join(sessionsDir, "hash1", id);
  fs.mkdirSync(dir, { recursive: true });
  const meta = { id, title: "Demo " + id, status: "idle", agentMode: "vibe", modelId: "auto", workspacePaths: [demoWs], createdAt: lastModifiedAt, lastModifiedAt };
  fs.writeFileSync(path.join(dir, "session.json"), JSON.stringify(meta));
  if (lines) fs.writeFileSync(path.join(dir, "messages.jsonl"), lines.map((p, i) => JSON.stringify({ id: "m" + i, timestamp: "2026-01-01T00:00:0" + i + "Z", payload: p })).join("\n") + "\n");
}
addSession("sess_older", "2026-01-01T00:00:00.000Z", [
  { type: "user", content: "Say PONG" },
  { type: "assistant", content: "PONG" },
  { type: "tool_call", toolName: "readFile", args: { path: "a.txt" } },
  { type: "tool_result", kind: "text", content: "ok" },
]);
addSession("sess_newest_empty", "2026-01-02T00:00:00.000Z", null); // newest session with no messages

const freePort = () =>
  new Promise((resolve) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
const port = await freePort();
const extPort = await freePort();
const deadPort = await freePort(); // nothing listens here
const base = "http://127.0.0.1:" + port;

// Prompt log goes to a temp dir so tests never write to the real ~/.kiro-bridge.
const logDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiro-bridge-log-")));
const promptLog = path.join(logDir, "prompts.log");
const readLog = () => (fs.existsSync(promptLog) ? fs.readFileSync(promptLog, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function startServer(extPortForServer, extraEnv = {}) {
  const child = spawn(process.execPath, ["src/server.mjs"], {
    cwd: root,
    env: {
      ...process.env,
      KIRO_BRIDGE_READ_ONLY: "0",
      KIRO_BRIDGE_PROMPT_LOG: promptLog,
      KIRO_BRIDGE_PORT: String(port),
      KIRO_BRIDGE_TOKEN: token,
      KIRO_BRIDGE_EXT_PORT: String(extPortForServer),
      KIRO_BRIDGE_EXT_TOKEN: extToken,
      KIRO_SESSIONS_DIR: sessionsDir,
      ...extraEnv,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.log = "";
  child.stdout.on("data", (d) => (child.log += d));
  child.stderr.on("data", (d) => (child.log += d));
  return child;
}
async function stop(child) {
  if (!child || child.exitCode !== null) return;
  child.kill("SIGTERM");
  await new Promise((r) => (child.exitCode !== null ? r() : child.on("exit", r)));
}
let child = startServer(extPort);

let passed = 0;
function check(name, cond, detail) {
  console.log((cond ? "PASS " : "FAIL ") + name + (detail ? "  " + detail : ""));
  if (!cond) throw new Error("failed: " + name);
  passed++;
}

async function waitReady() {
  for (let i = 0; i < 50; i++) {
    try {
      if ((await fetch(base + "/health")).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start:\n" + child.log);
}

let nextId = 1;
async function rpc(method, params, auth = token) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  if (auth !== null) headers.authorization = "Bearer " + auth;
  const res = await fetch(base + "/mcp", { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: nextId++, method, params }) });
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: res.status, body };
}
const toolJson = (r) => JSON.parse(r.body.result.content[0].text);
const call = (name, args = {}) => rpc("tools/call", { name, arguments: args });

// ---- Fixture workspace with .kiro/{specs,steering,hooks} ----
const fixtureWs = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiro-bridge-fixture-")));
const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "kiro-bridge-outside-")));
fs.writeFileSync(path.join(outside, "secret.txt"), "outside secret");
for (const [rel, body] of [
  [".kiro/specs/demo-feature/requirements.md", "# Requirements\nThe system shall reply PONG.\n"],
  [".kiro/specs/demo-feature/tasks.md", "- [ ] 1. Reply PONG\n"],
  [".kiro/steering/product.md", "# Product steering\n"],
  [".kiro/hooks/lint.kiro.hook", "hook body"],
  [".kiro/settings/mcp.json", "settings body"],
  [".kiro/specs/.hidden.md", "hidden"],
  [".kiro/specs/demo-feature/big.md", "x".repeat(60 * 1024)],
  ["package.json", "package body"],
]) {
  fs.mkdirSync(path.dirname(path.join(fixtureWs, rel)), { recursive: true });
  fs.writeFileSync(path.join(fixtureWs, rel), body);
}
fs.symlinkSync(path.join(outside, "secret.txt"), path.join(fixtureWs, ".kiro/specs/leak.md"));
fs.symlinkSync(outside, path.join(fixtureWs, ".kiro/steering/leak-dir"));

// ---- Mock vscode + the real extension.js ----
const vscodeCalls = [];
let created = 0;
let focusBroken = false;
let finishTurn; // resolves the pending sendPrompt, standing in for a long Kiro turn
const commands = new Map();
const vscodeMock = {
  commands: {
    registerCommand: (id, fn) => (commands.set(id, fn), { dispose() {} }),
    executeCommand: (id, ...args) => {
      vscodeCalls.push([id, ...args]);
      if (id === "kiroAgent.sessions.create") {
        const sid = ++created === 1 ? "sess_mock-created" : "sess_mock-created-" + created;
        fs.mkdirSync(path.join(sessionsDir, "hash1", sid), { recursive: true }); // Kiro writes the session folder on create
        return Promise.resolve({ sessionId: sid });
      }
      if (id === "kiroAgent.focusChatInput" && focusBroken) return Promise.reject(new Error("no chat view"));
      if (id === "kiroAgent.focusChatInput" || id === "kiroAgent.sessions.sendPrompt") return new Promise((r) => (finishTurn = r));
      return Promise.reject(new Error("unexpected command " + id));
    },
  },
  window: {
    createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
    showInformationMessage: (m) => console.log("    [status command]", m),
  },
  workspace: { workspaceFolders: [{ uri: { fsPath: demoWs } }, { uri: { fsPath: fixtureWs } }] },
};
const Module = require("node:module");
const origLoad = Module._load;
Module._load = function (request, ...rest) {
  return request === "vscode" ? vscodeMock : origLoad.call(this, request, ...rest);
};
process.env.KIRO_SESSIONS_DIR = sessionsDir;
process.env.KIRO_BRIDGE_EXT_PORT = String(extPort);
process.env.KIRO_BRIDGE_EXT_TOKEN = extToken;
const extension = require(path.join(root, "extension", "extension.js"));
const extBase = "http://127.0.0.1:" + extPort;
const extFetch = (p, opts = {}, auth = extToken, host) =>
  fetch(extBase + p, { ...opts, headers: { ...(auth ? { authorization: "Bearer " + auth } : {}), ...(host ? { host } : {}), "content-type": "application/json" } });

try {
  await waitReady();
  console.log("server up on " + base + " (ephemeral port, random token)");

  // ---- Slice 1 ----
  const health = await fetch(base + "/health");
  check("GET /health", health.status === 200 && (await health.json()).ok === true);

  let r = await rpc("initialize", {}, null);
  check("1. unauthenticated POST /mcp -> 401", r.status === 401, "status=" + r.status + " body=" + JSON.stringify(r.body));

  r = await rpc("initialize", {}, "wrong-token-wrong-token");
  check("2. wrong bearer token POST /mcp -> 401", r.status === 401, "status=" + r.status + " body=" + JSON.stringify(r.body));

  r = await rpc("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "0.0.1" } });
  check("3. MCP initialize -> 200", r.status === 200 && r.body.result?.serverInfo?.name === "kiro-bridge",
    "status=" + r.status + " serverInfo=" + JSON.stringify(r.body.result?.serverInfo) + " protocol=" + r.body.result?.protocolVersion);

  r = await rpc("tools/list", {});
  const names = (r.body.result?.tools || []).map((t) => t.name);
  check("4. tools/list", r.status === 200 && names.includes("kiro_list_sessions") && names.includes("kiro_read_session"), JSON.stringify(names));

  r = await call("kiro_list_sessions", { limit: 5 });
  const list = toolJson(r);
  check("5. tools/call kiro_list_sessions", r.status === 200 && list.sessions.length > 0, "total=" + list.total + " returned=" + list.sessions.length);
  for (const s of list.sessions) console.log("   ", s.id, s.lastModifiedAt, s.status, JSON.stringify(s.workspacePaths), "title=" + JSON.stringify(s.title));

  // Newest session can be an empty "New Session" with no messages.jsonl; read the newest one that has messages.
  let newest = list.sessions[0].id;
  for (const cand of list.sessions) {
    const probe = toolJson(await call("kiro_read_session", { sessionId: cand.id, limit: 1 }));
    if (probe.messageCount > 0) { newest = cand.id; break; }
  }
  if (newest !== list.sessions[0].id) console.log("    newest session " + list.sessions[0].id + " has no messages; reading " + newest);
  r = await call("kiro_read_session", { sessionId: newest, limit: 10 });
  const read = toolJson(r);
  check("6. tools/call kiro_read_session (newest)", r.status === 200 && read.session?.id === newest && read.messages.length > 0,
    "messages=" + read.messages.length + " of " + read.messageCount + " malformed=" + read.malformedLines);
  console.log("    session:", JSON.stringify(read.session));
  for (const m of read.messages) console.log("   ", m.timestamp, m.role.padEnd(19), "chars=" + m.text.length, JSON.stringify(m.text.slice(0, 40)));

  r = await call("kiro_read_session", { sessionId: "../../etc/passwd" });
  check("extra: path-like sessionId rejected", r.body.result?.isError === true, JSON.stringify(r.body.result?.content?.[0]?.text));

  r = await call("kiro_list_sessions", { workspaceFilter: "demo-project", limit: 50 });
  const filtered = toolJson(r);
  check("extra: workspaceFilter", filtered.sessions.every((s) => s.workspacePaths.some((p) => p.includes("demo-project"))), "matched=" + filtered.total);

  const nf = await fetch(base + "/nope");
  check("extra: unknown path -> 404", nf.status === 404);
  const gm = await fetch(base + "/mcp", { headers: { authorization: "Bearer " + token } });
  check("extra: GET /mcp with auth -> 405", gm.status === 405, "status=" + gm.status);

  // ---- Slice 2: extension ----
  console.log("\n-- Slice 2 --");
  r = await call("kiro_read_session", { sessionId: newest, limit: 50 });
  const all = toolJson(r).messages;
  check("S2.1 read_session drops \"...\" reasoning placeholders", all.every((m) => !(m.role === "assistant" && m.text.trim() === "...")), "messages=" + all.length);

  const syntax = spawnSync(process.execPath, ["--check", "extension/extension.js"], { cwd: root, encoding: "utf8" });
  check("S2.2 node --check extension/extension.js", syntax.status === 0, syntax.stderr.trim());

  extension.activate({ subscriptions: [] });
  let eh;
  for (let i = 0; i < 50; i++) {
    try {
      eh = await extFetch("/health");
      if (eh.ok) break;
    } catch {}
    await new Promise((res) => setTimeout(res, 100));
  }
  const ehBody = await eh.json();
  check("S2.3 extension GET /health", eh.status === 200 && ehBody.ok === true && ehBody.port === extPort, JSON.stringify(ehBody));
  check("S2.4 extension registered kiroBridge.status", commands.has("kiroBridge.status"));
  await commands.get("kiroBridge.status")();

  let x = await extFetch("/health", {}, null);
  check("S2.5 extension no token -> 401", x.status === 401, "status=" + x.status);
  x = await extFetch("/health", {}, "wrong-token");
  check("S2.6 extension wrong token -> 401", x.status === 401, "status=" + x.status);
  x = await new Promise((resolve, reject) => {
    const q = http.get({ host: "127.0.0.1", port: extPort, path: "/health", headers: { host: "evil.example.com:" + extPort, authorization: "Bearer " + extToken } }, (res) => { res.resume(); res.on("end", () => resolve(res)); });
    q.on("error", reject);
  });
  check("S2.7 extension foreign Host header -> 403", x.statusCode === 403, "status=" + x.statusCode);
  x = await extFetch("/prompt", { method: "POST", body: JSON.stringify({ prompt: "   " }) });
  check("S2.8 extension empty prompt -> 400", x.status === 400, "status=" + x.status);

  // ---- Slice 2: MCP tools ----
  r = await rpc("tools/list", {});
  const names2 = (r.body.result?.tools || []).map((t) => t.name);
  check("S2.9 tools/list has all 6 tools", ["kiro_list_sessions", "kiro_read_session", "kiro_ide_status", "kiro_send_prompt"].every((n) => names2.includes(n)), JSON.stringify(names2));

  r = await call("kiro_ide_status");
  const st = toolJson(r);
  check("S2.10 kiro_ide_status sees extension + workspace", r.body.result?.isError !== true && st.reachable === true && st.workspaces.length === 2 && st.workspaces.includes(fixtureWs), JSON.stringify(st));

  vscodeCalls.length = 0;
  const t0 = Date.now();
  r = await call("kiro_send_prompt", { prompt: "Add a health check endpoint", sessionId: newest });
  const sent = toolJson(r);
  const ms = Date.now() - t0;
  check("S2.11 kiro_send_prompt existing session -> accepted, no wait on turn",
    r.body.result?.isError !== true && sent.accepted === true && sent.sessionId === newest && ms < 3000 && typeof finishTurn === "function",
    "ms=" + ms + " " + JSON.stringify(sent));
  check("S2.12 extension showed the session (viewSession) then submitted the prompt through Kiro's chat input",
    JSON.stringify(vscodeCalls) === JSON.stringify([["kiroAgent.viewSession", newest], ["kiroAgent.focusChatInput", { prompt: "Add a health check endpoint", submit: true }]]), JSON.stringify(vscodeCalls));
  finishTurn();

  // ---- Session persistence: follow-ups stay in one chat, newSession: true starts a new one ----
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const send = async (args) => {
    vscodeCalls.length = 0;
    const res = await call("kiro_send_prompt", args);
    await sleep(60);
    const out = toolJson(res);
    finishTurn?.();
    return { out, calls: JSON.stringify(vscodeCalls) };
  };
  const sendCalls = (id, prompt) => JSON.stringify([["kiroAgent.viewSession", id], ["kiroAgent.focusChatInput", { prompt, submit: true }]]);
  const createdCalls = (id, prompt) => JSON.stringify([["kiroAgent.sessions.create"], ...JSON.parse(sendCalls(id, prompt))]);

  let t = await send({ prompt: "Follow-up question" });
  check("S2.13 no sessionId continues the active session (no create)",
    t.out.accepted === true && t.out.sessionId === newest && t.out.newSession === false && t.calls === sendCalls(newest, "Follow-up question"), JSON.stringify(t));
  t = await send({ prompt: "Start something new", newSession: true });
  check("S2.13b newSession: true creates a new session",
    t.out.accepted === true && t.out.sessionId === "sess_mock-created" && t.out.newSession === true && t.calls === createdCalls("sess_mock-created", "Start something new"), JSON.stringify(t));
  t = await send({ prompt: "Continue the new thing" });
  check("S2.13c next prompt without sessionId stays in the new session",
    t.out.sessionId === "sess_mock-created" && t.out.newSession === false && t.calls === sendCalls("sess_mock-created", "Continue the new thing"), JSON.stringify(t));
  t = await send({ prompt: "Back to the old chat", sessionId: "sess_older" });
  check("S2.13d explicit sessionId targets that session and becomes active",
    t.out.sessionId === "sess_older" && t.calls === sendCalls("sess_older", "Back to the old chat"), JSON.stringify(t));
  t = await send({ prompt: "And continue there" });
  check("S2.13e following prompt continues sess_older", t.out.sessionId === "sess_older" && t.calls === sendCalls("sess_older", "And continue there"), JSON.stringify(t));
  x = await extFetch("/prompt", { method: "POST", body: JSON.stringify({ prompt: "hi", newSession: "yes" }) });
  check("S2.13f non-boolean newSession -> 400", x.status === 400, "status=" + x.status);
  await send({ prompt: "Target a vanished chat", sessionId: "sess_gone" });
  t = await send({ prompt: "Reuse the vanished chat" });
  const fallbackOk = t.calls === createdCalls("sess_mock-created-2", "Reuse the vanished chat");
  check("S2.13g reused session that no longer exists -> falls back to a new session", fallbackOk, JSON.stringify(t));
  t = await send({ prompt: "After the fallback" });
  check("S2.13h later prompts stay in the fallback session", t.out.sessionId === "sess_mock-created-2", JSON.stringify(t));
  focusBroken = true;
  t = await send({ prompt: "Chat input unavailable" });
  focusBroken = false;
  check("S2.13i chat input unavailable -> falls back to sessions.sendPrompt",
    t.calls === JSON.stringify([["kiroAgent.viewSession", "sess_mock-created-2"], ["kiroAgent.focusChatInput", { prompt: "Chat input unavailable", submit: true }], ["kiroAgent.sessions.sendPrompt", "sess_mock-created-2", "Chat input unavailable"]]), JSON.stringify(t));
  vscodeMock.window.state = { focused: false };
  t = await send({ prompt: "Window in background" });
  delete vscodeMock.window.state;
  check("S2.13j Kiro window not focused -> sends directly instead of leaving text in the chat box",
    t.calls === JSON.stringify([["kiroAgent.viewSession", "sess_mock-created-2"], ["kiroAgent.sessions.sendPrompt", "sess_mock-created-2", "Window in background"]]), JSON.stringify(t));

  // ---- v1 polish: .kiro file tools ----
  console.log("\n-- .kiro file tools --");
  r = await rpc("tools/list", {});
  const tools3 = r.body.result?.tools || [];
  const names3 = tools3.map((t) => t.name);
  const six = ["kiro_list_sessions", "kiro_read_session", "kiro_ide_status", "kiro_send_prompt", "kiro_list_kiro_files", "kiro_read_kiro_file"];
  check("P.1 tools/list returns all 6 tools", six.every((n) => names3.includes(n)) && names3.length === 6, JSON.stringify(names3));
  check("P.2 kiro file tools are readOnlyHint", ["kiro_list_kiro_files", "kiro_read_kiro_file"].every((n) => tools3.find((t) => t.name === n)?.annotations?.readOnlyHint === true));

  r = await call("kiro_list_kiro_files");
  const def = toolJson(r);
  check("P.3 kiro_list_kiro_files default workspace = open IDE workspace", r.body.result?.isError !== true && def.workspace === fs.realpathSync(demoWs),
    "workspace=" + def.workspace + " dirs=" + JSON.stringify(def.dirs) + " count=" + def.count);

  r = await call("kiro_list_kiro_files", { workspacePath: fixtureWs });
  const fl = toolJson(r);
  const paths = (fl.files || []).map((f) => f.path).sort();
  check("P.4 kiro_list_kiro_files fixture lists specs/steering/hooks only, skips hidden + escaping symlinks",
    r.body.result?.isError !== true &&
      JSON.stringify(paths) === JSON.stringify(["hooks/lint.kiro.hook", "specs/demo-feature/big.md", "specs/demo-feature/requirements.md", "specs/demo-feature/tasks.md", "steering/product.md"]) &&
      fl.files.every((f) => typeof f.size === "number" && !Number.isNaN(Date.parse(f.mtime))),
    JSON.stringify(paths));

  r = await call("kiro_read_kiro_file", { workspacePath: fixtureWs, relativePath: "specs/demo-feature/requirements.md" });
  const rd = toolJson(r);
  check("P.5 kiro_read_kiro_file reads specs file", r.body.result?.isError !== true && rd.content.includes("reply PONG") && rd.truncated === false, JSON.stringify(rd.content));
  r = await call("kiro_read_kiro_file", { workspacePath: fixtureWs, relativePath: "steering/product.md" });
  check("P.6 kiro_read_kiro_file reads steering file", r.body.result?.isError !== true && toolJson(r).content.includes("Product steering"), JSON.stringify(toolJson(r).content));

  r = await call("kiro_read_kiro_file", { workspacePath: fixtureWs, relativePath: "specs/demo-feature/big.md" });
  const big = toolJson(r);
  check("P.7 kiro_read_kiro_file caps at 50KB", big.truncated === true && big.content.length === 50 * 1024 && big.size === 60 * 1024, "truncated=" + big.truncated + " chars=" + big.content.length + " size=" + big.size);

  for (const [id, rel] of [
    ["P.8", "../package.json"],
    ["P.9", "/etc/passwd"],
    ["P.10", "specs/../../package.json"],
    ["P.11", "settings/mcp.json"],
    ["P.12", "specs/leak.md"],
    ["P.13", "steering/leak-dir/secret.txt"],
  ]) {
    r = await call("kiro_read_kiro_file", { workspacePath: fixtureWs, relativePath: rel });
    const t = r.body.result?.content?.[0]?.text || "";
    check(id + " kiro_read_kiro_file rejects " + rel, r.body.result?.isError === true && !t.includes("outside secret"), t.replace(/\s+/g, " "));
  }

  r = await call("kiro_list_kiro_files", { workspacePath: "/etc" });
  check("P.14 kiro_list_kiro_files rejects disallowed workspacePath /etc", r.body.result?.isError === true, (r.body.result?.content?.[0]?.text || "").replace(/\s+/g, " "));
  r = await call("kiro_read_kiro_file", { workspacePath: "/etc", relativePath: "specs/x.md" });
  check("P.15 kiro_read_kiro_file rejects disallowed workspacePath /etc", r.body.result?.isError === true, (r.body.result?.content?.[0]?.text || "").replace(/\s+/g, " "));
  r = await call("kiro_list_kiro_files", { workspacePath: outside });
  check("P.16 kiro_list_kiro_files rejects unknown temp dir", r.body.result?.isError === true, (r.body.result?.content?.[0]?.text || "").replace(/\s+/g, " "));

  // ---- Read-only mode and prompt log ----
  console.log("\n-- Read-only mode and prompt log --");
  let logged = readLog();
  const last = logged[logged.length - 1] || {};
  check("L.1 successful kiro_send_prompt calls append to the prompt log", logged.length > 0, "lines=" + logged.length);
  check("L.2 log line has ISO time, sessionId, newSession, and prompt",
    !Number.isNaN(Date.parse(last.time)) && /Z$/.test(last.time) && last.sessionId === "sess_mock-created-2" && last.newSession === false && last.prompt === "Window in background",
    JSON.stringify(last));
  check("L.3 prompt log is mode 0600", (fs.statSync(promptLog).mode & 0o777) === 0o600, "mode=" + (fs.statSync(promptLog).mode & 0o777).toString(8));
  const before = logged.length;
  t = await send({ prompt: "  First line of a long prompt " + "x".repeat(200) + "\nsecond line must not be logged", newSession: true });
  logged = readLog();
  const multi = logged[logged.length - 1];
  check("L.4 log keeps the trimmed first line, capped at 120 chars, with newSession true",
    t.out.accepted === true && logged.length === before + 1 && multi.sessionId === t.out.sessionId && multi.newSession === true &&
      multi.prompt.length === 120 && multi.prompt.startsWith("First line of a long prompt xxx") && !multi.prompt.includes("second line"),
    JSON.stringify(multi));
  r = await call("kiro_send_prompt", { prompt: "hello", sessionId: "sess_older" });
  check("L.5 normal mode still sends", r.body.result?.isError !== true && toolJson(r).accepted === true, JSON.stringify(toolJson(r)));
  finishTurn?.();

  // Log path whose parent is a regular file, so creating or appending the log fails.
  const blocker = path.join(logDir, "not-a-dir");
  fs.writeFileSync(blocker, "");
  await stop(child);
  child = startServer(extPort, { KIRO_BRIDGE_PROMPT_LOG: path.join(blocker, "prompts.log") });
  await waitReady();
  t = await send({ prompt: "Log cannot be written" });
  check("L.6 log write failure does not break kiro_send_prompt", t.out.accepted === true, JSON.stringify(t.out));
  check("L.7 log write failure is reported on stderr", child.log.includes("prompt log write failed"), child.log.trim().split("\n").pop());

  await stop(child);
  child = startServer(extPort, { KIRO_BRIDGE_READ_ONLY: "1" });
  await waitReady();
  r = await rpc("tools/list", {});
  const roNames = (r.body.result?.tools || []).map((x) => x.name);
  check("R.1 read-only mode: tools/list has the 5 read tools and no kiro_send_prompt",
    roNames.length === 5 && !roNames.includes("kiro_send_prompt") && ["kiro_list_sessions", "kiro_read_session", "kiro_ide_status", "kiro_list_kiro_files", "kiro_read_kiro_file"].every((n) => roNames.includes(n)),
    JSON.stringify(roNames));
  vscodeCalls.length = 0;
  r = await call("kiro_send_prompt", { prompt: "should not reach Kiro" });
  await sleep(60);
  check("R.2 read-only mode: calling kiro_send_prompt fails and nothing reaches the extension",
    (r.body.error || r.body.result?.isError === true) && vscodeCalls.length === 0, JSON.stringify(r.body));
  r = await call("kiro_read_session", { sessionId: "sess_older", limit: 5 });
  check("R.3 read-only mode: read tools still work", r.body.result?.isError !== true && toolJson(r).session?.id === "sess_older");

  await stop(child);
  child = startServer(extPort);
  await waitReady();
  r = await rpc("tools/list", {});
  check("R.4 normal mode after read-only: kiro_send_prompt is back", (r.body.result?.tools || []).some((x) => x.name === "kiro_send_prompt"));

  extension.deactivate();
  await stop(child);

  // ---- Slice 2: extension unreachable ----
  child = startServer(deadPort);
  await waitReady();
  r = await call("kiro_ide_status");
  check("S2.14 kiro_ide_status when extension down -> clean error", r.body.result?.isError === true && toolJson(r).reachable === false, JSON.stringify(toolJson(r)));
  r = await call("kiro_send_prompt", { prompt: "hello" });
  check("S2.15 kiro_send_prompt when extension down -> clean error", r.status === 200 && r.body.result?.isError === true && toolJson(r).accepted === false, JSON.stringify(toolJson(r)));

  r = await call("kiro_list_kiro_files");
  const fb = toolJson(r);
  check("P.17 kiro_list_kiro_files with IDE down falls back to newest session's workspace", r.body.result?.isError !== true && fb.workspace === fs.realpathSync(demoWs), "workspace=" + fb.workspace);
  r = await call("kiro_list_kiro_files", { workspacePath: fixtureWs });
  check("P.18 fixture workspace rejected once IDE (which opened it) is down", r.body.result?.isError === true, (r.body.result?.content?.[0]?.text || "").replace(/\s+/g, " "));

  console.log("\nAll " + passed + " checks passed");
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
} finally {
  try {
    extension.deactivate();
  } catch {}
  await stop(child);
  fs.rmSync(fixtureWs, { recursive: true, force: true });
  fs.rmSync(outside, { recursive: true, force: true });
  fs.rmSync(sessionsDir, { recursive: true, force: true });
  fs.rmSync(logDir, { recursive: true, force: true });
  fs.rmSync(path.dirname(demoWs), { recursive: true, force: true });
  console.log("server stopped, exit code " + child.exitCode + ", signal " + child.signalCode);
}
