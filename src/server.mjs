// Stateless Streamable HTTP MCP server, bound to 127.0.0.1, Bearer auth on /mcp.
// Reads Kiro IDE sessions from disk; sends prompts via the local kiro-bridge IDE extension.
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { listSessions, readSession } from "./sessions.mjs";
import { ideHealth, idePrompt } from "./ide-client.mjs";
import { listKiroFiles, readKiroFile } from "./kiro-files.mjs";

const TOKEN = process.env.KIRO_BRIDGE_TOKEN || "";
if (TOKEN.length < 16) {
  console.error("KIRO_BRIDGE_TOKEN must be set and at least 16 characters");
  process.exit(1);
}
const PORT = Number(process.env.KIRO_BRIDGE_PORT || 3847);
const HOST = "127.0.0.1";
const MAX_BODY = 1024 * 1024;
// KIRO_BRIDGE_READ_ONLY=1 (set by ./bridge.sh start --read-only) leaves kiro_send_prompt unregistered.
const READ_ONLY = process.env.KIRO_BRIDGE_READ_ONLY === "1";

const sha = (s) => crypto.createHash("sha256").update(s).digest();
const TOKEN_HASH = sha(TOKEN);
function authorized(req) {
  const h = req.headers.authorization || "";
  if (!h.startsWith("Bearer ")) return false;
  return crypto.timingSafeEqual(sha(h.slice(7)), TOKEN_HASH);
}

function send(res, status, body, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) reject(new Error("body too large"));
      else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

const asText = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] });
const asError = (obj) => ({ ...asText(obj), isError: true });
const limitSchema = z.number().int().min(1).max(50).optional().describe("Max items to return, 1-50 (default 10)");

// Append one line per accepted prompt to ~/.kiro-bridge/prompts.log (KIRO_BRIDGE_PROMPT_LOG overrides the path).
// Never throws: a logging failure must not break the tool call.
function logPrompt(prompt, sessionId, newSession) {
  try {
    const file = process.env.KIRO_BRIDGE_PROMPT_LOG || path.join(os.homedir(), ".kiro-bridge", "prompts.log");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const firstLine = prompt.split("\n")[0].trim().slice(0, 120);
    const entry = { time: new Date().toISOString(), sessionId: sessionId ?? null, newSession: newSession === true, prompt: firstLine };
    fs.appendFileSync(file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    fs.chmodSync(file, 0o600);
  } catch (e) {
    console.error("prompt log write failed:", e.message);
  }
}

function buildMcpServer() {
  const mcp = new McpServer({ name: "kiro-bridge", version: "0.1.0" });
  mcp.registerTool(
    "kiro_list_sessions",
    {
      description: "List Kiro IDE chat sessions from ~/.kiro/sessions, newest first (read-only).",
      inputSchema: {
        workspaceFilter: z.string().optional().describe("Case-insensitive substring match on workspace paths"),
        limit: limitSchema,
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => asText(listSessions(args)),
  );
  mcp.registerTool(
    "kiro_read_session",
    {
      description: "Read one Kiro IDE chat session: metadata plus its latest messages (read-only).",
      inputSchema: { sessionId: z.string().describe("Session id from kiro_list_sessions"), limit: limitSchema },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const out = readSession(args);
      return out.error ? asError(out) : asText(out);
    },
  );
  mcp.registerTool(
    "kiro_ide_status",
    {
      description: "Check whether the kiro-bridge IDE extension is reachable in Kiro IDE, and which workspace folders are open.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const r = await ideHealth();
      return r.error ? asError({ reachable: false, error: r.error }) : asText({ reachable: true, ...r.body });
    },
  );
  if (!READ_ONLY) mcp.registerTool(
    "kiro_send_prompt",
    {
      description:
        "Send a prompt to Kiro IDE chat. Decide which chat it belongs in: " +
        "(1) Follow-up or more work on the same task: omit sessionId and newSession; it continues the active Kiro chat (a chat is created only if none exists yet). " +
        "(2) The user starts an unrelated task or topic, or asks for a new chat: pass newSession: true to open a brand-new chat. " +
        "(3) The user points at a specific older chat: pass its sessionId from kiro_list_sessions. " +
        "Returns the sessionId used as soon as Kiro accepts the prompt; use kiro_read_session to follow progress and read the reply.",
      inputSchema: {
        prompt: z.string().min(1).describe("Prompt text to send to Kiro"),
        sessionId: z.string().optional().describe("Target a specific existing chat (id from kiro_list_sessions). Omit for the active chat."),
        newSession: z.boolean().optional().describe("true = open a brand-new chat (unrelated task, new topic, or the user asked for a new chat). false or omitted = continue the active chat."),
      },
    },
    async ({ prompt, sessionId, newSession }) => {
      const r = await idePrompt({ prompt, ...(sessionId ? { sessionId } : {}), ...(newSession ? { newSession: true } : {}) });
      if (r.error) return asError({ accepted: false, error: r.error });
      if (!r.body || r.body.accepted !== true) return asError({ accepted: false, error: "IDE extension did not accept the prompt" });
      logPrompt(prompt, r.body.sessionId, r.body.newSession);
      return asText({
        accepted: true,
        sessionId: r.body.sessionId,
        newSession: r.body.newSession === true,
        note: "Prompt submitted to Kiro IDE. Poll kiro_read_session to check progress and read the reply.",
      });
    },
  );
  const workspacePathSchema = z
    .string()
    .optional()
    .describe("Kiro workspace folder; defaults to the workspace open in Kiro IDE, else the newest session's workspace");
  mcp.registerTool(
    "kiro_list_kiro_files",
    {
      description: "List files under a Kiro workspace's .kiro/specs, .kiro/steering, and .kiro/hooks (read-only). Only known Kiro workspaces are allowed.",
      inputSchema: { workspacePath: workspacePathSchema },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const out = await listKiroFiles(args);
      return out.error ? asError(out) : asText(out);
    },
  );
  mcp.registerTool(
    "kiro_read_kiro_file",
    {
      description:
        "Read one file under a Kiro workspace's .kiro/specs, .kiro/steering, or .kiro/hooks (read-only, capped at 50KB). relativePath is relative to .kiro, e.g. specs/my-feature/tasks.md.",
      inputSchema: {
        workspacePath: workspacePathSchema,
        relativePath: z.string().describe("Path relative to <workspace>/.kiro, e.g. specs/my-feature/tasks.md"),
      },
      annotations: { readOnlyHint: true },
    },
    async (args) => {
      const out = await readKiroFile(args);
      return out.error ? asError(out) : asText(out);
    },
  );
  return mcp;
}

const httpServer = http.createServer(async (req, res) => {
  const url = (req.url || "").split("?")[0];
  if (url === "/health") {
    if (req.method !== "GET") return send(res, 405, { error: "method not allowed" }, { allow: "GET" });
    return send(res, 200, { ok: true });
  }
  if (url !== "/mcp") return send(res, 404, { error: "not found" });
  if (!authorized(req)) return send(res, 401, { error: "unauthorized" }, { "www-authenticate": "Bearer" });
  if (req.method !== "POST") return send(res, 405, { error: "method not allowed" }, { allow: "POST" });

  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
  // Stateless: fresh server + transport per request.
  const mcp = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on("close", () => {
    transport.close();
    mcp.close();
  });
  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (e) {
    console.error("mcp error:", e.message);
    if (!res.headersSent) send(res, 500, { error: "internal error" });
  }
});

httpServer.listen(PORT, HOST, () => console.log("kiro-bridge listening on http://" + HOST + ":" + PORT));
