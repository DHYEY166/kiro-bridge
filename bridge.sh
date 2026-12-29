#!/usr/bin/env bash
set -euo pipefail

export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"

BRIDGE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="$HOME/.kiro-bridge"
TOKEN_FILE="$STATE_DIR/mcp-token"
SERVER_PID="$STATE_DIR/server.pid"
NGROK_PID="$STATE_DIR/ngrok.pid"
MODE_FILE="$STATE_DIR/mode"
PORT="${KIRO_BRIDGE_PORT:-3847}"
EXT_PORT="${KIRO_BRIDGE_EXT_PORT:-3848}"

# Optional static ngrok domain: env var first, then ~/.kiro-bridge/ngrok-domain. If neither is set, ngrok picks a random URL.
NGROK_DOMAIN="${KIRO_BRIDGE_NGROK_DOMAIN:-}"
if [ -z "$NGROK_DOMAIN" ] && [ -f "$STATE_DIR/ngrok-domain" ]; then
  NGROK_DOMAIN="$(tr -d "[:space:]" < "$STATE_DIR/ngrok-domain")"
fi

mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"

get_ngrok_url() {
  curl -sS http://127.0.0.1:4040/api/tunnels 2>/dev/null | node -e '
    let raw = "";
    process.stdin.on("data", c => raw += c);
    process.stdin.on("end", () => {
      try {
        const d = JSON.parse(raw);
        const t = (d.tunnels || []).find(x => (x.public_url || "").startsWith("https://") && String(x.config?.addr || "").includes(process.argv[1]));
        console.log(t ? t.public_url : "");
      } catch { console.log(""); }
    });
  ' "$PORT" 2>/dev/null || true
}

print_status() {
  local srv="down" ext="down" url=""
  if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then srv="up"; fi
  if lsof -nP -iTCP:"$EXT_PORT" -sTCP:LISTEN >/dev/null 2>&1; then ext="up"; fi
  url="$(get_ngrok_url)"
  echo "server=$srv (127.0.0.1:$PORT)"
  echo "ide_ext=$ext (127.0.0.1:$EXT_PORT)"
  local mode="full"
  if [ "$srv" = "up" ] && [ -f "$MODE_FILE" ] && [ "$(cat "$MODE_FILE")" = "read-only" ]; then mode="read-only"; fi
  echo "mode=$mode"
  if [ -n "$url" ]; then
    echo "ngrok_url=$url"
    echo "mcp_endpoint=${url}/mcp"
  else
    echo "ngrok_url=none"
    echo "mcp_endpoint=none"
  fi
}

cmd_start() {
  command -v node >/dev/null || { echo "node not found in PATH" >&2; exit 1; }
  command -v ngrok >/dev/null || { echo "ngrok not found in PATH" >&2; exit 1; }
  if [ ! -s "$TOKEN_FILE" ]; then
    node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' > "$TOKEN_FILE"
    chmod 600 "$TOKEN_FILE"
  fi
  local token
  token="$(cat "$TOKEN_FILE")"

  if ! lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "$MODE" > "$MODE_FILE"
    (cd "$BRIDGE_DIR" && KIRO_BRIDGE_TOKEN="$token" KIRO_BRIDGE_PORT="$PORT" KIRO_BRIDGE_READ_ONLY="$READ_ONLY" nohup node src/server.mjs > "$STATE_DIR/server.log" 2>&1 < /dev/null & echo $! > "$SERVER_PID")
    sleep 1
    # bash 3.2 can record the wrong $! for a background job inside ( ); trust the listener pid.
    listener=$(lsof -tnP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | head -1)
    [ -n "${listener:-}" ] && echo "$listener" > "$SERVER_PID"
  fi

  local url
  url="$(get_ngrok_url)"
  if [ -z "$url" ]; then
    local url_args=()
    [ -n "$NGROK_DOMAIN" ] && url_args=(--url "$NGROK_DOMAIN")
    nohup ngrok http "$PORT" ${url_args[@]+"${url_args[@]}"} --log=stdout > "$STATE_DIR/ngrok.log" 2>&1 < /dev/null &
    echo $! > "$NGROK_PID"
    for _ in 1 2 3 4 5 6 7 8; do
      sleep 1
      url="$(get_ngrok_url)"
      [ -n "$url" ] && break
    done
  fi

  print_status
}

cmd_stop() {
  for pf in "$SERVER_PID" "$NGROK_PID"; do
    if [ -f "$pf" ]; then
      pid="$(cat "$pf" 2>/dev/null || true)"
      if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
        kill "$pid" 2>/dev/null || true
      fi
      rm -f "$pf"
    fi
  done
  sleep 1
  print_status
}

ACTION="${1:-status}"
READ_ONLY=0
MODE="full"
if [ "${2:-}" = "--read-only" ] && { [ "$ACTION" = "start" ] || [ "$ACTION" = "restart" ]; }; then
  READ_ONLY=1
  MODE="read-only"
elif [ $# -gt 1 ]; then
  echo "Usage: $0 {start|stop|restart|status} [--read-only]" >&2
  exit 2
fi

case "$ACTION" in
  start)   cmd_start ;;
  stop)    cmd_stop ;;
  restart) cmd_stop; cmd_start ;;
  status)  print_status ;;
  *) echo "Usage: $0 {start|stop|restart|status} [--read-only]" >&2; exit 2 ;;
esac
