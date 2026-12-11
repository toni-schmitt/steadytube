#!/usr/bin/env bash
set -euo pipefail

LABEL="dev.steadytube"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ -n "${BUN_BIN:-}" && ( ! -f "${BUN_BIN}" || ! -x "${BUN_BIN}" ) ]]; then
  echo "Error: BUN_BIN=${BUN_BIN} is not an executable file. Point it at the bun binary or unset it." >&2
  exit 1
fi

BUN_BIN="${BUN_BIN:-$(command -v bun || true)}"
if [[ -z "${BUN_BIN}" ]]; then
  for candidate in "${HOME}/.bun/bin/bun" "/opt/homebrew/bin/bun" "/usr/local/bin/bun"; do
    if [[ -x "${candidate}" ]]; then
      BUN_BIN="${candidate}"
      break
    fi
  done
fi

if [[ -z "${BUN_BIN}" || ! -x "${BUN_BIN}" ]]; then
  echo "Error: bun binary not found. Install Bun (https://bun.sh) or pass BUN_BIN=/path/to/bun." >&2
  exit 1
fi

CONFIG_DIR="${HOME}/.config/steadytube"
CONFIG_FILE="${CONFIG_DIR}/config.json"
CACHE_DIR="${HOME}/Library/Caches/steadytube"
LOG_DIR="${HOME}/Library/Logs/steadytube"
PLIST_DIR="${HOME}/Library/LaunchAgents"
PLIST_PATH="${PLIST_DIR}/${LABEL}.plist"

mkdir -p "${CONFIG_DIR}" "${CACHE_DIR}" "${LOG_DIR}" "${PLIST_DIR}"

if [[ ! -f "${CONFIG_FILE}" ]]; then
  cat > "${CONFIG_FILE}" <<'EOF'
{
  "host": "127.0.0.1",
  "port": 8787,
  "logLevel": "info",
  "playback": {
    "enableBgutilPot": true,
    "bgutilPotUrl": "http://127.0.0.1:4416",
    "authFallback": {
      "enabled": false,
      "cookiesFromBrowser": "firefox",
      "firefoxProfile": ""
    },
    "ephemeralBuffer": {
      "enabled": true,
      "maxCacheBytes": 2147483648,
      "ttlSeconds": 3600,
      "maxFormatHeight": 1080
    }
  }
}
EOF
  echo "Created default config at ${CONFIG_FILE}"
else
  echo "Keeping existing config at ${CONFIG_FILE}"
fi

LAUNCHER_BIN="${REPO_DIR}/scripts/steadytube"
chmod +x "${LAUNCHER_BIN}"

SERVICE_PATH="/opt/homebrew/bin:/usr/local/bin:${HOME}/.bun/bin:${HOME}/.local/bin:${HOME}/.deno/bin:/usr/bin:/bin:/usr/sbin:/sbin"

# sed rather than ${var//&/&amp;}: from bash 5.2 on, an unquoted & in that replacement stands for
# the matched text. LC_ALL=C makes sed work on bytes: under a locale whose encoding the path does
# not match, sed fails, and the here-document below would write an empty value without stopping.
xml_escape() {
  LC_ALL=C sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' <<<"$1"
}

# The new plist is written and linted next to the target, so a plist launchd would reject never
# replaces the one of the running agent.
NEW_PLIST="$(mktemp "${PLIST_DIR}/.${LABEL}.plist.XXXXXX")"
trap 'rm -f "${NEW_PLIST}"' EXIT

cat > "${NEW_PLIST}" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "${LAUNCHER_BIN}")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "${REPO_DIR}")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>$(xml_escape "${SERVICE_PATH}")</string>
    <key>HOME</key>
    <string>$(xml_escape "${HOME}")</string>
    <key>BUN_BIN</key>
    <string>$(xml_escape "${BUN_BIN}")</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$(xml_escape "${LOG_DIR}/launchd.stdout.log")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "${LOG_DIR}/launchd.stderr.log")</string>
</dict>
</plist>
EOF

plutil -lint -s "${NEW_PLIST}"

DOMAIN="gui/$(id -u)"

# bootout addresses the agent by its label, not its file, so the file is replaced first: a move
# that fails then leaves the running agent alone.
mv "${NEW_PLIST}" "${PLIST_PATH}"
launchctl bootout "${DOMAIN}/${LABEL}" 2>/dev/null || true
launchctl bootstrap "${DOMAIN}" "${PLIST_PATH}"
launchctl kickstart -k "${DOMAIN}/${LABEL}" 2>/dev/null || true

echo ""
echo "Installed and started LaunchAgent: ${PLIST_PATH}"
echo "Logs:   ${LOG_DIR}/daemon.log"
echo "Config: ${CONFIG_FILE}"
echo "Verify: curl -s http://127.0.0.1:8787/api/v1/stats"
