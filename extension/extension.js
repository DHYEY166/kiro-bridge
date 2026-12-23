// Kiro IDE extension: token-checked HTTP endpoint on 127.0.0.1 that forwards prompts to Kiro chat.
// Zero dependencies: Node built-ins + vscode.
"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vscode = require("vscode");

const MAX_PROMPT_BYTES = 100 * 1024;
const MAX_BODY = MAX_PROMPT_BYTES + 4096;
const sha = (s) => crypto.createHash("sha256").update(s).digest();

let server = null;
let out = null;
let port = 0;
let lastError = null;
let activeSessionId = null; // where prompts without a sessionId go, until newSession: true

// Env override (tests) or per-user file ~/.kiro-bridge/ext-token, created once with owner-only perms.
function loadToken() {
  const env = (process.env.KIRO_BRIDGE_EXT_TOKEN || "").trim();
  if (env) return env;
  const dir = path.join(os.homedir(), ".kiro-bridge");
  const file = path.join(dir, "ext-token");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(file, token + "\n", { mode: 0o600 });
  return token;
}

function send(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("body too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function recordError(sessionId, err) {
  lastError = { sessionId, message: String((err && err.message) || err), at: new Date().toISOString() };
  if (out) out.appendLine("sendPrompt failed for " + sessionId + ": " + lastError.message);
}

async function handlePrompt(req, res) {
  let body;
  try {
    body = await readJson(req);
  } catch (e) {
    return send(res, e.status || 400, { error: e.message });
  }
  const prompt = body && body.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) return send(res, 400, { error: "prompt must be a non-empty string" });
  if (Buffer.byteLength(prompt, "utf8") > MAX_PROMPT_BYTES) return send(res, 413, { error: "prompt exceeds 100KB" });
  let sessionId = body.sessionId;
  if (sessionId !== undefined && (typeof sessionId !== "string" || !sessionId.trim() || sessionId.length > 200)) {
    return send(res, 400, { error: "sessionId must be a non-empty string" });
  }
  if (body.newSession !== undefined && typeof body.newSession !== "boolean") return send(res, 400, { error: "newSession must be a boolean" });
  // One chat per conversation: an explicit sessionId wins, else reuse the active session, else start one.
  let reused = false;
  if (sessionId !== undefined) {
    activeSessionId = sessionId;
  } else if (body.newSession !== true && activeSessionId) {
    sessionId = activeSessionId;
    reused = true;
  } else {
    sessionId = await createSession(res);
    if (!sessionId) return;
  }
  // sendPrompt awaits the whole Kiro turn, which can take minutes. Kick it off and answer 202 now.
  deliver(sessionId, prompt, reused);
  return send(res, 202, { ok: true, sessionId, accepted: true, newSession: sessionId !== body.sessionId && !reused });
}

async function createSession(res) {
  let id;
  try {
    const created = await vscode.commands.executeCommand("kiroAgent.sessions.create");
    id = created && created.sessionId;
  } catch (e) {
    send(res, 500, { error: "kiroAgent.sessions.create failed: " + ((e && e.message) || e) });
    return null;
  }
  if (typeof id !== "string" || !id) {
    send(res, 500, { error: "kiroAgent.sessions.create returned no sessionId" });
    return null;
  }
  activeSessionId = id;
  return id;
}

// Show the session in the chat panel, then submit the prompt through Kiro's own chat input so the question appears as a
// normal user message. Falls back to sessions.sendPrompt (same turn, but no visible question bubble) if the chat input is unavailable or the window is not focused.
// If a reused session is gone, start a new one.
async function deliver(target, prompt, reused) {
  const view = (id) => vscode.commands.executeCommand("kiroAgent.viewSession", id).then(undefined, () => {});
  const submit = async (id) => {
    await view(id);
    // Kiro's chat input only submits while its window has focus. Otherwise the text would sit in the box, so send directly.
    const focused = !vscode.window.state || vscode.window.state.focused !== false;
    try {
      if (!focused) throw new Error("Kiro window is not focused");
      await vscode.commands.executeCommand("kiroAgent.focusChatInput", { prompt, submit: true });
    } catch (_) {
      await vscode.commands.executeCommand("kiroAgent.sessions.sendPrompt", id, prompt);
    }
  };
  try {
    if (reused && !sessionExists(target)) throw new Error("session " + target + " no longer exists");
    await submit(target);
    if (lastError && lastError.sessionId === target) lastError = null;
  } catch (e) {
    recordError(target, e);
    if (!reused) return;
    activeSessionId = null;
    try {
      const created = await vscode.commands.executeCommand("kiroAgent.sessions.create");
      const id = created && created.sessionId;
      if (typeof id !== "string" || !id) return;
      activeSessionId = id;
      await submit(id);
    } catch (e2) {
      recordError(null, e2);
    }
  }
}

// Kiro keeps each chat in ~/.kiro/sessions/<workspace-hash>/<sessionId>/.
function sessionExists(id) {
  const root = process.env.KIRO_SESSIONS_DIR || path.join(os.homedir(), ".kiro", "sessions");
  try {
    return fs.readdirSync(root).some((ws) => fs.existsSync(path.join(root, ws, id)));
  } catch (_) {
    return false;
  }
}

function activate(context) {
  port = Number(process.env.KIRO_BRIDGE_EXT_PORT || 3848);
  out = vscode.window.createOutputChannel("Kiro Bridge");
  const tokenHash = sha(loadToken());
  const allowedHosts = new Set(["127.0.0.1:" + port, "localhost:" + port]);

  server = http.createServer(async (req, res) => {
    if (!allowedHosts.has(String(req.headers.host || "").toLowerCase())) return send(res, 403, { error: "forbidden host" });
    const h = req.headers.authorization || "";
    if (!h.startsWith("Bearer ") || !crypto.timingSafeEqual(sha(h.slice(7)), tokenHash)) return send(res, 401, { error: "unauthorized" });
    const url = (req.url || "").split("?")[0];
    if (url === "/health") {
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
      const workspaces = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
      return send(res, 200, { ok: true, workspaces, port, lastError });
    }
    if (url === "/prompt") {
      if (req.method !== "POST") return send(res, 405, { error: "method not allowed" });
      try {
        return await handlePrompt(req, res);
      } catch (e) {
        if (!res.headersSent) return send(res, 500, { error: "internal error" });
        return;
      }
    }
    return send(res, 404, { error: "not found" });
  });
  server.on("error", (e) => {
    recordError(null, e);
    out.appendLine("Kiro Bridge could not listen on 127.0.0.1:" + port + ": " + e.message);
  });
  server.listen(port, "127.0.0.1", () => out.appendLine("listening on 127.0.0.1:" + port));

  context.subscriptions.push(
    out,
    vscode.commands.registerCommand("kiroBridge.status", async () => {
      const up = server && server.listening;
      vscode.window.showInformationMessage(
        "Kiro Bridge: " + (up ? "listening on 127.0.0.1:" + port : "not listening on port " + port) + (lastError ? " | last error: " + lastError.message : ""),
      );
    }),
    { dispose: () => server && server.close() },
  );
}

function deactivate() {
  if (server) server.close();
  server = null;
}

module.exports = { activate, deactivate };
