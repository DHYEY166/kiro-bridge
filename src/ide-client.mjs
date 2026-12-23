// Tiny client for the local kiro-bridge IDE extension (127.0.0.1 only).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const NOT_RUNNING =
  "Kiro IDE bridge is not reachable. Make sure Kiro IDE is open with the kiro-bridge-ide extension installed and enabled.";

function extPort() {
  return Number(process.env.KIRO_BRIDGE_EXT_PORT || 3848);
}

function extToken() {
  const env = (process.env.KIRO_BRIDGE_EXT_TOKEN || "").trim();
  if (env) return env;
  try {
    return fs.readFileSync(path.join(os.homedir(), ".kiro-bridge", "ext-token"), "utf8").trim();
  } catch {
    return "";
  }
}

async function call(method, pathname, body) {
  const token = extToken();
  if (!token) return { error: "No IDE extension token found (~/.kiro-bridge/ext-token). " + NOT_RUNNING };
  try {
    const res = await fetch("http://127.0.0.1:" + extPort() + pathname, {
      method,
      headers: { authorization: "Bearer " + token, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10000),
    });
    let json = null;
    try {
      json = await res.json();
    } catch {}
    if (!res.ok) {
      const why = res.status === 401 ? "IDE extension rejected the token" : (json && json.error) || "HTTP " + res.status;
      return { error: "IDE extension error: " + why, status: res.status };
    }
    return { status: res.status, body: json };
  } catch (e) {
    return { error: NOT_RUNNING + " (" + ((e.cause && e.cause.code) || e.name) + ")" };
  }
}

export const ideHealth = () => call("GET", "/health");
export const idePrompt = (payload) => call("POST", "/prompt", payload);
