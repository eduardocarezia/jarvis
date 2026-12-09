#!/usr/bin/env bash
# Detached macOS Hot-Swap Updater with Watchdog & Automatic Rollback for Jarvis.app.
#
# Sequence:
#   1. Validate SOURCE_APP and (unless SKIP_CODESIGN_CHECK=1) verify strict codesign +
#      Authority=Jarvis Self-Signed (+ optional EXPECTED_CERT_SHA1) BEFORE touching the running app.
#   2. Stop the running Jarvis app cleanly (SIGTERM -> grace wait -> SIGKILL) and remove stale CONTROL_SOCK
#      only if no live listener remains.
#   3. Atomically back up TARGET_APP -> BACKUP_APP and copy SOURCE_APP -> TARGET_APP via `ditto`.
#   4. Launch updated TARGET_APP.
#   5. Watchdog up to WAIT_TIMEOUT_SECS (default 12s, polling every 0.3s) querying CONTROL_SOCK with the
#      real sidekick.mjs NDJSON protocol: {"id":1,"method":"status","params":{}}\n.
#   6. On copy/launch failure or watchdog timeout: kill hung new app, restore BACKUP_APP -> TARGET_APP,
#      atomically mark MANIFEST_PATH with rolledBack=true, relaunch restored TARGET_APP, and exit 2.

set -euo pipefail

SOURCE_APP="${SOURCE_APP:-}"
TARGET_APP="${TARGET_APP:-/Applications/Jarvis.app}"
BACKUP_APP="${BACKUP_APP:-/Applications/Jarvis.app.prev}"
CONTROL_SOCK="${CONTROL_SOCK:-$HOME/Jarvis/Data/control.sock}"
MANIFEST_PATH="${MANIFEST_PATH:-$HOME/Jarvis/Data/pending-update-report.json}"
APP_PID="${APP_PID:-}"
WAIT_TIMEOUT_SECS="${WAIT_TIMEOUT_SECS:-12}"
STOP_GRACE_SECS="${STOP_GRACE_SECS:-6}"
LAUNCH_CMD="${LAUNCH_CMD:-}"
LOG_FILE="${LOG_FILE:-$HOME/Jarvis/Data/self-update.log}"
SKIP_CODESIGN_CHECK="${SKIP_CODESIGN_CHECK:-0}"
EXPECTED_AUTHORITY="${EXPECTED_AUTHORITY:-Jarvis Self-Signed}"
EXPECTED_CERT_SHA1="${EXPECTED_CERT_SHA1:-936660E63DEBE69BCF07DA3E2B20966D02B1165C}"

while [ $# -gt 0 ]; do
  case "$1" in
    --source-app) SOURCE_APP="$2"; shift 2 ;;
    --target-app) TARGET_APP="$2"; shift 2 ;;
    --backup-app) BACKUP_APP="$2"; shift 2 ;;
    --control-sock) CONTROL_SOCK="$2"; shift 2 ;;
    --manifest) MANIFEST_PATH="$2"; shift 2 ;;
    --app-pid) APP_PID="$2"; shift 2 ;;
    --wait-timeout) WAIT_TIMEOUT_SECS="$2"; shift 2 ;;
    --stop-grace) STOP_GRACE_SECS="$2"; shift 2 ;;
    --launch-cmd) LAUNCH_CMD="$2"; shift 2 ;;
    --log-file) LOG_FILE="$2"; shift 2 ;;
    --skip-codesign-check) SKIP_CODESIGN_CHECK=1; shift ;;
    --expected-authority) EXPECTED_AUTHORITY="$2"; shift 2 ;;
    --expected-cert-sha1) EXPECTED_CERT_SHA1="$2"; shift 2 ;;
    *)
      printf 'Unknown argument: %s\n' "$1" >&2
      exit 1
      ;;
  esac
done

mkdir -p "$(dirname "$LOG_FILE")" 2>/dev/null || true

log() {
  local ts
  ts="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  printf '[%s] [self-update] %s\n' "$ts" "$*" >> "$LOG_FILE" 2>/dev/null || true
}

fail_preflight() {
  log "PREFLIGHT_ABORT: $1"
  printf 'self-update-apply: %s\n' "$1" >&2
  exit 1
}

# ---------- 1. Pre-flight validation (BEFORE touching the running app) ----------

log "START source=$SOURCE_APP target=$TARGET_APP backup=$BACKUP_APP sock=$CONTROL_SOCK timeout=${WAIT_TIMEOUT_SECS}s"

[ -n "$SOURCE_APP" ] || fail_preflight "SOURCE_APP is required"
[ -d "$SOURCE_APP" ] || fail_preflight "SOURCE_APP does not exist: $SOURCE_APP"
[ -n "$TARGET_APP" ] || fail_preflight "TARGET_APP is required"
[ -n "$BACKUP_APP" ] || fail_preflight "BACKUP_APP is required"
[ "$SOURCE_APP" != "$TARGET_APP" ] || fail_preflight "SOURCE_APP and TARGET_APP must differ"
[ "$BACKUP_APP" != "$TARGET_APP" ] || fail_preflight "BACKUP_APP and TARGET_APP must differ"

if [ "$SKIP_CODESIGN_CHECK" != "1" ]; then
  if ! codesign --verify --deep --strict "$SOURCE_APP" >> "$LOG_FILE" 2>&1; then
    fail_preflight "codesign --verify --deep --strict failed for $SOURCE_APP"
  fi
  CS_INFO="$(codesign -dvv "$SOURCE_APP" 2>&1 || true)"
  if ! printf '%s\n' "$CS_INFO" | grep -Fq "Authority=${EXPECTED_AUTHORITY}"; then
    fail_preflight "codesign authority mismatch (expected Authority=${EXPECTED_AUTHORITY})"
  fi
  if [ -n "$EXPECTED_CERT_SHA1" ]; then
    CERT_TMP="$(mktemp -d)"
    ACTUAL_SHA1=""
    if codesign -d --extract-certificates="${CERT_TMP}/cert" "$SOURCE_APP" >/dev/null 2>&1 && [ -f "${CERT_TMP}/cert0" ]; then
      ACTUAL_SHA1="$(/usr/bin/openssl x509 -inform DER -in "${CERT_TMP}/cert0" -noout -fingerprint -sha1 2>/dev/null \
        | sed 's/^[^=]*=//' | tr -d ':' | tr '[:lower:]' '[:upper:]' || true)"
    fi
    rm -rf "$CERT_TMP"
    EXPECTED_NORM="$(printf '%s' "$EXPECTED_CERT_SHA1" | tr -d ':' | tr '[:lower:]' '[:upper:]')"
    if [ -z "$ACTUAL_SHA1" ] || [ "$ACTUAL_SHA1" != "$EXPECTED_NORM" ]; then
      fail_preflight "certificate SHA-1 mismatch (expected=${EXPECTED_NORM}, got=${ACTUAL_SHA1:-none})"
    fi
  fi
  log "CODESIGN_OK authority=${EXPECTED_AUTHORITY} sha1=${EXPECTED_CERT_SHA1:-any}"
else
  log "CODESIGN_SKIPPED (SKIP_CODESIGN_CHECK=1)"
fi

# ---------- Helpers ----------

SELF_PID="$$"

find_target_pids() {
  /usr/bin/python3 - "$TARGET_APP" "$SELF_PID" <<'PY'
import os, subprocess, sys

target_prefix = os.path.normpath(sys.argv[1]) + "/Contents/MacOS/"
self_pid = int(sys.argv[2])
my_pid = os.getpid()

try:
    out = subprocess.check_output(["/bin/ps", "-axo", "pid=,command="], text=True, stderr=subprocess.DEVNULL)
except Exception:
    sys.exit(0)

pids = []
for line in out.splitlines():
    s = line.strip()
    if not s:
        continue
    parts = s.split(None, 1)
    if len(parts) < 2:
        continue
    try:
        pid = int(parts[0])
    except ValueError:
        continue
    cmd = parts[1]
    if pid in (self_pid, my_pid) or pid <= 1:
        continue
    if "self-update-apply.sh" in cmd:
        continue
    if target_prefix in cmd:
        pids.append(str(pid))

if pids:
    print(" ".join(pids))
PY
}

is_pid_alive() {
  local pid="$1"
  case "$pid" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$pid" -gt 1 ] || return 1
  kill -0 "$pid" 2>/dev/null
}

is_sock_alive() {
  local sock="$1"
  [ -S "$sock" ] || return 1
  /usr/bin/python3 - "$sock" <<'PY'
import socket, sys

sock_path = sys.argv[1]
s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
s.settimeout(0.3)
try:
    s.connect(sock_path)
    sys.exit(0)
except Exception:
    sys.exit(1)
finally:
    try:
        s.close()
    except Exception:
        pass
PY
}

stop_app_processes() {
  local extra_pid="${1:-}"
  local target_pids pids="" p
  target_pids="$(find_target_pids || true)"

  if is_pid_alive "$extra_pid" && [ "$extra_pid" != "$SELF_PID" ]; then
    pids="$extra_pid"
  fi
  for p in $target_pids; do
    case " $pids " in
      *" $p "*) ;;
      *) pids="${pids:+$pids }$p" ;;
    esac
  done

  if [ -n "$pids" ]; then
    log "STOP_SIGTERM pids=$pids"
    for p in $pids; do
      kill -TERM "$p" 2>/dev/null || true
    done

    local deadline_ticks=$(( STOP_GRACE_SECS * 5 ))
    [ "$deadline_ticks" -lt 1 ] && deadline_ticks=1
    local i=0
    while [ "$i" -lt "$deadline_ticks" ]; do
      local still=""
      for p in $pids; do
        if is_pid_alive "$p"; then
          still="${still:+$still }$p"
        fi
      done
      local rem
      rem="$(find_target_pids || true)"
      for p in $rem; do
        case " $still " in
          *" $p "*) ;;
          *) still="${still:+$still }$p" ;;
        esac
      done
      [ -z "$still" ] && break
      pids="$still"
      sleep 0.2
      i=$(( i + 1 ))
    done

    local survivors=""
    for p in $pids $(find_target_pids || true); do
      if is_pid_alive "$p" && [ "$p" != "$SELF_PID" ]; then
        case " $survivors " in
          *" $p "*) ;;
          *) survivors="${survivors:+$survivors }$p" ;;
        esac
      fi
    done

    if [ -n "$survivors" ]; then
      log "STOP_SIGKILL pids=$survivors"
      for p in $survivors; do
        kill -KILL "$p" 2>/dev/null || true
      done
      sleep 0.3
    fi
  fi

  # Remove stale CONTROL_SOCK ONLY if no listener is alive so the watchdog cannot be fooled.
  if [ -e "$CONTROL_SOCK" ] || [ -S "$CONTROL_SOCK" ]; then
    if is_sock_alive "$CONTROL_SOCK"; then
      log "WARN: control.sock still has an active listener after stop; leaving socket intact"
    else
      rm -f "$CONTROL_SOCK" 2>/dev/null || true
      log "REMOVED_STALE_SOCK $CONTROL_SOCK"
    fi
  fi
}

launch_target() {
  if [ -n "$LAUNCH_CMD" ]; then
    log "LAUNCH_CUSTOM cmd=$LAUNCH_CMD"
    TARGET_APP="$TARGET_APP" CONTROL_SOCK="$CONTROL_SOCK" MANIFEST_PATH="$MANIFEST_PATH" \
      /bin/bash -c "$LAUNCH_CMD" </dev/null >> "$LOG_FILE" 2>&1
  else
    log "LAUNCH_OPEN $TARGET_APP"
    /usr/bin/open "$TARGET_APP" </dev/null >> "$LOG_FILE" 2>&1
  fi
}

wait_for_healthy_sock() {
  /usr/bin/python3 - "$CONTROL_SOCK" "$WAIT_TIMEOUT_SECS" <<'PY'
import json, os, socket, sys, time

sock_path = sys.argv[1]
timeout_secs = max(0.5, float(sys.argv[2]))
deadline = time.monotonic() + timeout_secs
payload = (json.dumps({"id": 1, "method": "status", "params": {}}) + "\n").encode("utf-8")

while time.monotonic() < deadline:
    if os.path.exists(sock_path):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        remaining = max(0.2, min(1.0, deadline - time.monotonic()))
        s.settimeout(remaining)
        try:
            s.connect(sock_path)
            s.sendall(payload)
            buf = b""
            while b"\n" not in buf and len(buf) < 1048576:
                chunk = s.recv(4096)
                if not chunk:
                    break
                buf += chunk
            line = buf.split(b"\n", 1)[0].decode("utf-8", errors="replace").strip()
            if line:
                msg = json.loads(line)
                res = msg.get("result") if isinstance(msg, dict) else None
                if (
                    isinstance(msg, dict)
                    and msg.get("ok") is True
                    and isinstance(res, dict)
                    and (res.get("running") is True or bool(res.get("version")) or isinstance(res.get("pid"), int))
                ):
                    pid = res.get("pid", "")
                    ver = res.get("version", "")
                    print(f"pid={pid} version={ver}")
                    sys.exit(0)
        except Exception:
            pass
        finally:
            try:
                s.close()
            except Exception:
                pass
    sleep_for = min(0.3, max(0.0, deadline - time.monotonic()))
    if sleep_for > 0:
        time.sleep(sleep_for)

sys.exit(1)
PY
}

mark_manifest_rollback() {
  local reason="$1"
  [ -n "$MANIFEST_PATH" ] || return 0
  /usr/bin/python3 - "$MANIFEST_PATH" "$reason" <<'PY'
import datetime, json, os, sys

manifest_path = sys.argv[1]
reason = sys.argv[2]
parent = os.path.dirname(manifest_path)
if parent:
    os.makedirs(parent, mode=0o700, exist_ok=True)

data = {}
if os.path.isfile(manifest_path):
    try:
        with open(manifest_path, "r", encoding="utf-8") as fh:
            loaded = json.load(fh)
            if isinstance(loaded, dict):
                data = loaded
    except Exception:
        data = {}

data["rolledBack"] = True
data["rollbackReason"] = reason
data["rolledBackAt"] = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"

tmp_path = f"{manifest_path}.{os.getpid()}.tmp"
fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
try:
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        json.dump(data, fh, indent=2, ensure_ascii=False)
        fh.flush()
        os.fsync(fh.fileno())
    os.replace(tmp_path, manifest_path)
except Exception:
    try:
        os.unlink(tmp_path)
    except Exception:
        pass
    raise
PY
}

HAVE_BACKUP=0

rollback() {
  local reason="$1"
  log "ROLLBACK_START reason=$reason"
  stop_app_processes ""
  if [ "$HAVE_BACKUP" -eq 1 ] && [ -e "$BACKUP_APP" ]; then
    rm -rf "$TARGET_APP" 2>/dev/null || true
    if mv "$BACKUP_APP" "$TARGET_APP"; then
      xattr -cr "$TARGET_APP" 2>/dev/null || true
      log "ROLLBACK_RESTORED $BACKUP_APP -> $TARGET_APP"
    else
      log "ROLLBACK_ERROR failed to move $BACKUP_APP -> $TARGET_APP"
    fi
  else
    log "ROLLBACK_WARN no backup available at $BACKUP_APP"
  fi
  if ! mark_manifest_rollback "$reason"; then
    log "ROLLBACK_WARN failed to update manifest at $MANIFEST_PATH"
  fi
  if [ -d "$TARGET_APP" ]; then
    launch_target || log "ROLLBACK_WARN failed to relaunch restored app"
  fi
  log "ROLLBACK_COMPLETE reason=$reason"
  printf 'self-update-apply: rolled back (%s)\n' "$reason" >&2
  exit 2
}

# ---------- 2. Stop running app cleanly ----------

stop_app_processes "$APP_PID"

# ---------- 3. Atomic backup + swap ----------

if [ -e "$BACKUP_APP" ]; then
  rm -rf "$BACKUP_APP"
fi

if [ -e "$TARGET_APP" ]; then
  if ! mv "$TARGET_APP" "$BACKUP_APP"; then
    fail_preflight "failed to back up $TARGET_APP to $BACKUP_APP"
  fi
  HAVE_BACKUP=1
  log "BACKUP_OK $TARGET_APP -> $BACKUP_APP"
fi

if ! /usr/bin/ditto "$SOURCE_APP" "$TARGET_APP" >> "$LOG_FILE" 2>&1; then
  rollback "ditto copy failed from $SOURCE_APP to $TARGET_APP"
fi
xattr -cr "$TARGET_APP" 2>/dev/null || true
log "SWAP_OK $SOURCE_APP -> $TARGET_APP"

# ---------- 4. Launch new app ----------

if ! launch_target; then
  rollback "failed to launch updated app at $TARGET_APP"
fi

# ---------- 5. Watchdog (real control.sock status check) ----------

HEALTH_INFO=""
if HEALTH_INFO="$(wait_for_healthy_sock 2>/dev/null)"; then
  log "UPDATE_HEALTHY $HEALTH_INFO"
  exit 0
fi

# ---------- 6. Automatic Rollback on watchdog timeout ----------

rollback "watchdog timeout after ${WAIT_TIMEOUT_SECS}s waiting for healthy control.sock"
