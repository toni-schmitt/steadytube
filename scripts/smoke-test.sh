#!/usr/bin/env bash
set -euo pipefail

DIST_DIR="${1:-dist}"
BIN="${DIST_DIR}/steadytube"

if [[ ! -x "${BIN}" ]]; then
  echo "Missing executable: ${BIN}" >&2
  exit 1
fi

VERSION_OUT="$("${BIN}" --version)"
echo "Version: ${VERSION_OUT}"
grep -q "^steadytube " <<<"${VERSION_OUT}" || {
  echo "Unexpected --version output: ${VERSION_OUT}" >&2
  exit 1
}

# Without a terminal, setup has to stop instead of waiting for answers or starting the daemon.
if SETUP_OUT="$("${BIN}" setup 2>&1 </dev/null)"; then
  echo "Expected setup to fail without a terminal, got: ${SETUP_OUT}" >&2
  exit 1
fi
grep -q "run it in a terminal" <<<"${SETUP_OUT}" || {
  echo "Unexpected setup output without a terminal: ${SETUP_OUT}" >&2
  exit 1
}

TMP_DIR="$(mktemp -d)"
PORT=$((20000 + (RANDOM % 20000)))
cleanup() {
  local status=$?
  # The daemon is still running only when the test failed, possibly because it ignored SIGTERM, so
  # SIGKILL keeps the wait below from hanging.
  if [[ -n "${PID:-}" ]]; then
    kill -KILL "${PID}" 2>/dev/null || true
    wait "${PID}" 2>/dev/null || true
  fi
  # The daemon's output and log live in TMP_DIR, so a failure shows them before they are deleted.
  if [[ "${status}" -ne 0 ]]; then
    for file in "${TMP_DIR}/daemon.out" "${TMP_DIR}"/logs/*; do
      [[ -f "${file}" ]] || continue
      echo "--- ${file#"${TMP_DIR}/"}" >&2
      cat "${file}" >&2
    done
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

# Every request has a deadline, so a daemon that accepts a connection and never answers fails the
# test instead of holding the job until the runner's limit. -q, which has to come first, skips
# ~/.curlrc: retries there would stretch the deadline, and --fail would break the status checks.
fetch() {
  curl -q -sS --connect-timeout 2 --max-time 5 "$@"
}

STEADYTUBE_PORT="${PORT}" \
STEADYTUBE_CACHE_DIR="${TMP_DIR}/cache" \
STEADYTUBE_LOG_DIR="${TMP_DIR}/logs" \
STEADYTUBE_CONFIG="${TMP_DIR}/config.json" \
  "${BIN}" >"${TMP_DIR}/daemon.out" 2>&1 &
PID=$!

# The daemon answers within a second of starting. The deadline counts from the start rather than
# per attempt, so a daemon that accepts connections and never answers fails within about 12 s.
STARTUP_DEADLINE=$((SECONDS + 10))
until fetch -f --max-time 2 "http://127.0.0.1:${PORT}/api/v1/stats" > "${TMP_DIR}/stats.json" 2>/dev/null; do
  if ! kill -0 "${PID}" 2>/dev/null; then
    wait "${PID}" && DAEMON_STATUS=0 || DAEMON_STATUS=$?
    unset PID
    echo "Daemon exited with status ${DAEMON_STATUS} before it answered /api/v1/stats" >&2
    exit 1
  fi
  if (( SECONDS >= STARTUP_DEADLINE )); then
    echo "Daemon failed to answer /api/v1/stats on port ${PORT} within 10 s" >&2
    exit 1
  fi
  sleep 0.2
done

grep -q '"name":"steadytube"' "${TMP_DIR}/stats.json" || {
  echo "Unexpected stats response: $(cat "${TMP_DIR}/stats.json")" >&2
  exit 1
}

# Verify trailing-slash route normalization
STATUS_SLASH="$(fetch -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/api/v1/stats/")"
[[ "${STATUS_SLASH}" == "200" ]] || {
  echo "Expected 200 on /api/v1/stats/, got ${STATUS_SLASH}" >&2
  exit 1
}

# Verify invalid video ID & path traversal return 400
STATUS_BAD_VID="$(fetch -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/api/v1/videos/bad!id")"
[[ "${STATUS_BAD_VID}" == "400" ]] || {
  echo "Expected 400 on invalid video id, got ${STATUS_BAD_VID}" >&2
  exit 1
}
STATUS_BAD_PB="$(fetch -o /dev/null -w '%{http_code}' "http://127.0.0.1:${PORT}/videoplayback?v=..%2F..%2Fetc%2Fpasswd&fid=137")"
[[ "${STATUS_BAD_PB}" == "400" ]] || {
  echo "Expected 400 on traversal videoplayback v param, got ${STATUS_BAD_PB}" >&2
  exit 1
}

# Verify DNS-rebinding Host guard and cross-origin guard
STATUS_BAD_HOST="$(fetch -o /dev/null -w '%{http_code}' -H 'Host: evil.example.com' "http://127.0.0.1:${PORT}/api/v1/stats")"
[[ "${STATUS_BAD_HOST}" == "403" ]] || {
  echo "Expected 403 on non-loopback Host header, got ${STATUS_BAD_HOST}" >&2
  exit 1
}
STATUS_BAD_ORIGIN="$(fetch -o /dev/null -w '%{http_code}' -H 'Origin: https://evil.example.com' "http://127.0.0.1:${PORT}/api/v1/stats")"
[[ "${STATUS_BAD_ORIGIN}" == "403" ]] || {
  echo "Expected 403 on remote web Origin, got ${STATUS_BAD_ORIGIN}" >&2
  exit 1
}
STATUS_NULL_ORIGIN="$(fetch -o /dev/null -w '%{http_code}' -H 'Origin: null' "http://127.0.0.1:${PORT}/api/v1/stats")"
[[ "${STATUS_NULL_ORIGIN}" == "403" ]] || {
  echo "Expected 403 on Origin: null, got ${STATUS_NULL_ORIGIN}" >&2
  exit 1
}
STATUS_APP_ORIGIN="$(fetch -o /dev/null -w '%{http_code}' -H 'Origin: app://bundle' "http://127.0.0.1:${PORT}/api/v1/stats")"
[[ "${STATUS_APP_ORIGIN}" == "200" ]] || {
  echo "Expected 200 on FreeTube Origin: app://bundle, got ${STATUS_APP_ORIGIN}" >&2
  exit 1
}

# SIGTERM runs the shutdown handler, which exits 0 once the server has stopped.
kill "${PID}"
for _ in $(seq 1 50); do
  kill -0 "${PID}" 2>/dev/null || break
  sleep 0.2
done
if kill -0 "${PID}" 2>/dev/null; then
  echo "Daemon did not exit within 10 s of SIGTERM" >&2
  exit 1
fi
wait "${PID}" && DAEMON_STATUS=0 || DAEMON_STATUS=$?
unset PID
[[ "${DAEMON_STATUS}" -eq 0 ]] || {
  echo "Daemon exited with status ${DAEMON_STATUS} after SIGTERM" >&2
  exit 1
}

echo "Smoke test passed: $(cat "${TMP_DIR}/stats.json")"
