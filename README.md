# kiro-bridge

A local MCP server and a small Kiro IDE extension. Together they let any MCP client send prompts into Kiro IDE chat, read the replies, and inspect your specs, steering files, and hooks. No more copying prompts and diffs between an AI assistant and the Kiro chat panel.

It runs on your Mac, binds to loopback only, and is reached through an HTTPS tunnel with Bearer auth.

Walkthrough video: [Kiro Bridge: Let an AI Assistant Drive Kiro IDE Over MCP (Setup and Live Walkthrough)](https://youtu.be/-IqyaxXlhDo)

## Why this exists

While working across Grok Bot and Kiro IDE, I kept doing the same thing. I would ask an AI assistant for a plan, copy the prompt, paste it into the Kiro chat panel, wait, then copy the diff or the answer back. That loop was the slowest part of the build. Kiro IDE had no front door for an outside client, so I built one: an MCP server that any assistant can call, and a lightweight extension that hands prompts to Kiro's own chat sessions.

## Architecture

![Architecture: MCP client, tunnel, MCP server on 3847, Kiro IDE extension on 3848](docs/screenshots/01-architecture.png)

```
 MCP client
     |
     | HTTPS + Bearer token
     v
 HTTPS tunnel (ngrok)
     |
     v
 MCP server          127.0.0.1:3847   (src/server.mjs)
     |        \
     |         +--> reads ~/.kiro/sessions and <workspace>/.kiro/{specs,steering,hooks}
     | HTTP + Bearer token
     v
 Kiro IDE extension  127.0.0.1:3848   (extension/)
     |
     v
 Kiro IDE chat       kiroAgent.sessions.create / kiroAgent.sessions.sendPrompt
```

- The MCP server is a stateless Streamable HTTP server. Every request gets a fresh server and transport.
- Reading is done straight from disk: chat sessions under ~/.kiro/sessions and files under <workspace>/.kiro.
- Writing goes through the extension, which calls Kiro's own commands, so Kiro handles the prompt exactly as if you had typed it.

## Repo layout

```
bridge.sh              start | stop | restart | status for the server and the tunnel
src/server.mjs         Streamable HTTP MCP server, auth, tool registration
src/sessions.mjs       read-only scanner for Kiro chat sessions
src/kiro-files.mjs     read-only access to .kiro/specs, steering, hooks
src/ide-client.mjs     HTTP client for the Kiro IDE extension
extension/             Kiro IDE extension that submits prompts to Kiro chat
test/smoke.mjs         end-to-end tests with fixtures, no real Kiro data needed
.github/workflows/     CI: npm ci, npm test, bash -n bridge.sh on Node 20, 22, 24
```

## Prerequisites

- macOS with Kiro IDE
- Node.js 18 or newer (I run Node 24)
- [ngrok](https://ngrok.com) installed and signed in. The free plan is enough, and a free static domain is optional
- An MCP client that supports Streamable HTTP and custom headers

## Quickstart

```bash
git clone https://github.com/DHYEY166/kiro-bridge.git
cd kiro-bridge
npm install

# install the Kiro IDE extension, then reload the Kiro window
ln -s "$PWD/extension" ~/.kiro/extensions/dhyey.kiro-bridge-ide-0.1.0

./bridge.sh start      # prints mcp_endpoint
cat ~/.kiro-bridge/mcp-token
```

Optional, to keep the same public URL across restarts: claim a free static domain in the ngrok dashboard and save it on one line.

```bash
echo "your-domain.ngrok-free.dev" > ~/.kiro-bridge/ngrok-domain
```

![bridge.sh start printing the server, extension, and MCP endpoint](docs/screenshots/02-bridge-start.png)

Add the endpoint to your MCP client as a Streamable HTTP server. Field names differ between clients, but the three values are always the same: the type, the URL, and the Authorization header.

```json
{
  "mcpServers": {
    "kiro-bridge": {
      "url": "https://your-domain.ngrok-free.dev/mcp",
      "headers": {
        "Authorization": "Bearer <redacted-token>"
      }
    }
  }
}
```

Use the contents of ~/.kiro-bridge/mcp-token in place of <redacted-token>.

Other commands: ./bridge.sh status, ./bridge.sh stop, ./bridge.sh restart.

To let clients read Kiro but not send prompts, start the bridge in read-only mode with ./bridge.sh start --read-only or ./bridge.sh restart --read-only. In this mode kiro_send_prompt is not offered, so clients see only the five read tools. ./bridge.sh status prints mode=read-only or mode=full. A normal ./bridge.sh restart goes back to full mode. To switch modes, use restart, because start leaves a server that is already running as it is.

## Connecting a new bot or assistant

Any new assistant connects the same way. Give it three things: the endpoint from ./bridge.sh status, the Streamable HTTP transport, and the header Authorization: Bearer plus the token. Once the connection is saved and enabled for that assistant, ask it to call kiro_ide_status. If it returns reachable: true, you are done. Each assistant you connect shares the same token, so rotate it by deleting ~/.kiro-bridge/mcp-token and running ./bridge.sh restart. A new token is generated and every client must be updated.

## How it works in practice

Start with kiro_ide_status. It confirms the extension is reachable and lists the workspaces open in Kiro IDE.

Then send a task with kiro_send_prompt. Kiro accepts it right away and returns a session id while the agent works inside the IDE.

![kiro_send_prompt returning accepted and a session id](docs/screenshots/03-send-prompt.png)

Poll kiro_read_session with that id to follow progress and read the reply, tool calls, and results.

Finally, kiro_list_kiro_files and kiro_read_kiro_file show your specs, steering, and hooks, so the assistant knows the plan before it asks for changes.

![kiro_list_kiro_files and kiro_read_kiro_file reading a spec](docs/screenshots/04-kiro-files.png)

The screenshots above were captured from the real server and extension code running against a fixture workspace, with paths shortened.

## Tools

| Tool | What it does |
| --- | --- |
| kiro_ide_status | Whether the IDE extension is reachable, and which workspaces are open |
| kiro_list_sessions | List Kiro chat sessions, newest first |
| kiro_read_session | Read one session's metadata and latest messages |
| kiro_send_prompt | Send a prompt to Kiro chat. By default it continues the active chat. Pass newSession: true for a new chat, or sessionId for a specific older one. Poll kiro_read_session for the reply |
| kiro_list_kiro_files | List files under .kiro/specs, .kiro/steering, .kiro/hooks |
| kiro_read_kiro_file | Read one of those files by path relative to .kiro, capped at 50KB |

All tools except kiro_send_prompt are read-only.

### Which chat does a prompt go to?

The calling assistant decides, using the tool description and two optional parameters. The bridge has no model of its own.

| You want | Pass | What happens |
| --- | --- | --- |
| Follow-up or more work on the same task | nothing extra | Continues the active Kiro chat. A chat is created only if none exists yet |
| A new task, a new topic, or "open a new chat" | newSession: true | Opens a brand-new chat and makes it the active one |
| A specific older chat | sessionId from kiro_list_sessions | Sends to that chat and makes it the active one |

The active chat is remembered until the Kiro window is reloaded. The chat is also shown in Kiro's chat panel, so you watch the prompt and the reply arrive. If the remembered chat no longer exists, the bridge starts a new one.

## Cost to run

0 dollars. The server and extension are local Node code, and the ngrok free plan covers one tunnel. There is no hosted component and no API key to buy.

## Configuration

State lives in ~/.kiro-bridge/, never in the repo:

| File | Purpose |
| --- | --- |
| mcp-token | Bearer token for /mcp, generated on first start (mode 0600) |
| ext-token | Token the server uses to call the IDE extension, generated by the extension (mode 0600) |
| ngrok-domain | Optional static ngrok domain, one line |
| server.log, ngrok.log, *.pid | Runtime logs and process ids |
| prompts.log | One line per prompt accepted by Kiro through kiro_send_prompt (mode 0600) |
| mode | Mode the running server was started in, read-only or full |

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| KIRO_BRIDGE_PORT | 3847 | MCP server port |
| KIRO_BRIDGE_EXT_PORT | 3848 | IDE extension port |
| KIRO_BRIDGE_NGROK_DOMAIN | unset | Static ngrok domain. Overrides ~/.kiro-bridge/ngrok-domain. If neither is set, ngrok assigns a random URL |
| KIRO_BRIDGE_READ_ONLY | 0 | 1 leaves kiro_send_prompt unregistered. bridge.sh sets it from --read-only |
| KIRO_BRIDGE_PROMPT_LOG | ~/.kiro-bridge/prompts.log | Where accepted prompts are logged |

## Security model

- The MCP server and the IDE extension bind to 127.0.0.1 only. The extension also rejects requests with a foreign Host header.
- /mcp requires a Bearer token. The server to extension hop uses a separate token. Both are compared with crypto.timingSafeEqual on SHA-256 digests.
- The only public exposure is the tunnel URL, protected by the Bearer token.
- File tools serve only workspaces that are open in Kiro IDE or appear in recent sessions, and only under .kiro/specs, .kiro/steering, .kiro/hooks. Path traversal and symlinks that escape those folders are rejected.
- kiro_send_prompt hands text to Kiro chat. What Kiro does with it follows your Kiro approval settings.
- Tokens are never committed. Treat mcp-token like a password.
- Every client that has the token can send prompts while the bridge runs in full mode. Start it with --read-only when clients should only look.
- Each prompt that Kiro accepts through kiro_send_prompt adds one line to ~/.kiro-bridge/prompts.log (mode 0600) with the time, the session id, whether it opened a new session, and the trimmed first line of the prompt (up to 120 characters). The log cannot tell which client sent a prompt. If the log cannot be written, the prompt is still sent.

## Honest limits

- Kiro IDE must be open on your Mac with the extension enabled. If it is closed, the read tools still work from disk, but kiro_send_prompt and kiro_ide_status report that the IDE is not reachable.
- One workspace is the default target at a time: the one open in Kiro, or the newest session's workspace if the IDE is down.
- kiro_send_prompt returns when Kiro accepts the prompt, not when the work finishes. You poll kiro_read_session for the result.
- A tunnel is required for a remote client. Without a static ngrok domain the URL changes on every restart.
- Messages from kiro_read_session are clipped: 2,000 characters per chat message and 500 per tool call or result.
- It is built against the Kiro IDE session layout and the kiroAgent.sessions commands I could verify on my own install, which was Kiro 1.6.8. A future Kiro release may change them.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| kiro_ide_status says the IDE bridge is not reachable (ECONNREFUSED) | Kiro IDE must be open. Confirm the symlink in ~/.kiro/extensions, reload the Kiro window, then run lsof -nP -iTCP:3848 -sTCP:LISTEN |
| 401 unauthorized from the MCP endpoint | The client token must match ~/.kiro-bridge/mcp-token exactly. Re-copy it and restart the client |
| mcp_endpoint=none after ./bridge.sh start | ngrok is not installed, not signed in, or the domain in ~/.kiro-bridge/ngrok-domain is not yours. See ~/.kiro-bridge/ngrok.log |
| Port 3847 is already in use | Set KIRO_BRIDGE_PORT to a free port and run ./bridge.sh restart |
| workspacePath is not a known Kiro workspace | Open that folder in Kiro IDE, or use a workspace that appears in your recent sessions |
| kiro_send_prompt returns accepted but nothing happens | Call kiro_ide_status and read lastError. Also check the Kiro Bridge output channel in Kiro, and your Kiro approval settings |
| The URL changed after a restart | Claim a free static ngrok domain and save it in ~/.kiro-bridge/ngrok-domain |

## Tests

```bash
npm test
```

64 of 64 checks pass. The suite runs the server and the extension against temporary fixtures (fake sessions, fake workspace, mocked vscode) and checks auth, MCP calls, path confinement, and failure modes. It does not touch your real Kiro data. CI runs npm ci, npm test, and bash -n bridge.sh on Node 20, 22, and 24.

## Built with

- Node.js with the official MCP TypeScript SDK (@modelcontextprotocol/sdk) and zod
- A zero-dependency Kiro IDE extension (Node built-ins and the vscode API)
- ngrok for the tunnel
- Built with help from AI assistants, and reviewed and tested by me

## License

MIT. See [LICENSE](LICENSE).
