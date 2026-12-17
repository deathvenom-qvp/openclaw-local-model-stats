#!/bin/bash
# Tests the Gateway method directly, then the popover end to end: a throwaway
# Gateway on port 18987 with its own state folder, a fake model server (18986),
# a fake metrics server (18985), a fake machine (sysfs, name lists, nvidia-smi)
# and a headless Chromium browser. Nothing here touches a running Gateway, a
# real model server or a real card. Run it after `npm run build`.
#
# Usage: test/run.sh
#   OPENCLAW_DIR=<dir>  OpenClaw to test against (default: node_modules/openclaw)
#   BROWSER=<path>      Chromium-family browser (default: Brave, Chrome or Chromium)
#   KEEP_SHOTS=<dir>    keep the screenshots; KEEP_LOG=<file> keeps the Gateway log
set -u
here=$(cd "$(dirname "$0")/.." && pwd)
# A Gateway run by systemd may use a newer Node than the login shell's default.
gw_node=$(systemctl --user show openclaw-gateway -p ExecStart --value 2>/dev/null | grep -oE '/[^ ;]*/bin/node' | head -1)
[ -n "$gw_node" ] && PATH="$(dirname "$gw_node"):$PATH"
oc=${OPENCLAW_DIR:-$(readlink -f "$here/node_modules/openclaw")}
[ -f "$oc/openclaw.mjs" ] || { echo "no OpenClaw at '$oc': set OPENCLAW_DIR, or link node_modules/openclaw (see README)"; exit 1; }
port=18987 model=18986 metrics=18985
listener() { ss -ltnp 2>/dev/null | grep "127.0.0.1:$1 " | grep -oE "pid=[0-9]+" | cut -d= -f2 | head -1; }
for p in $port $model $metrics 18984; do [ -n "$(ss -ltn 2>/dev/null | grep "127.0.0.1:$p ")" ] && { echo "port $p is in use"; exit 1; }; done
w=$(mktemp -d ~/local-model-stats-test.XXXX)
cleanup() {
  local p; p=$(listener $port); [ -n "$p" ] && kill "$p"
  for _ in $(seq 40); do [ -z "$(listener $port)" ] && break; sleep 1; done
  rm -rf -- "$w"
}
trap cleanup EXIT
mkdir "$w/home" "$w/state" "$w/ws" "$w/root"; chmod -R go-w "$w"
model() { echo "{\"id\":\"fake\",\"name\":\"fake\",\"contextWindow\":128000,\"maxTokens\":1000,\"input\":[\"text\"],\"reasoning\":false,\"cost\":{\"input\":0,\"output\":0,\"cacheRead\":0,\"cacheWrite\":0}}"; }
provider() { echo "{\"baseUrl\":\"http://127.0.0.1:$model/v1\",\"apiKey\":\"x\",\"api\":\"openai-completions\",\"models\":[$(model)]}"; }
cat > "$w/state/openclaw.json" <<J
{"gateway":{"mode":"local","port":$port,"bind":"loopback","auth":{"mode":"token","token":"testtoken-local-only"}},
 "agents":{"ownership":"explicit","defaults":{"workspace":"$w/ws","model":{"primary":"testlocal/fake"}},"entries":{"main":{},"cloud":{"model":{"primary":"cloudy/fake"}}}},
 "plugins":{"entries":{"local-model-stats":{"config":{"providers":["testlocal"],"metricsUrl":"http://127.0.0.1:$metrics/metrics"}}}},
 "models":{"providers":{"testlocal":$(provider),"cloudy":$(provider)}}}
J
run() { env -i HOME="$w/home" PATH="$(dirname "$(command -v node)"):/usr/bin:/bin" OPENCLAW_STATE_DIR="$w/state" OPENCLAW_CONFIG_PATH="$w/state/openclaw.json" OPENCLAW_SKIP_CHANNELS=1 OPENCLAW_SKIP_CRON=1 OPENCLAW_DISABLE_BONJOUR=1 LOCAL_MODEL_STATS_ROOT="$w/root" LOCAL_MODEL_STATS_NVIDIA_SMI="$w/root/nvidia-smi" "$@"; }
node "$here/test/unit.mjs" "$w" "$oc"; code=$?
run node "$oc/openclaw.mjs" plugins install --force --accept-capabilities "$here/package" 2>&1 | tail -4
(cd "$w" && run setsid node "$oc/dist/index.js" gateway --port $port > "$w/gw.log" 2>&1 &)
for _ in $(seq 60); do curl -sf -o /dev/null http://127.0.0.1:$port/ && break; sleep 1; done; sleep 6
node "$here/test/${SCRIPT:-e2e}.mjs" "$w" "$oc" || code=1
[ -n "${KEEP_SHOTS:-}" ] && mkdir -p "$KEEP_SHOTS" && cp "$w"/*.png "$KEEP_SHOTS"/
[ -n "${KEEP_LOG:-}" ] && cp "$w/gw.log" "$KEEP_LOG"
grep -E "FATAL|local-model-stats.*(rror|fail)" "$w/gw.log" | grep -v "FailedCount=0" | head
exit $code
