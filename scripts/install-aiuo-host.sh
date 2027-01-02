#!/usr/bin/env bash
# One-click Linux installer for aiuo-host (headless AIUO Agent Host).
# Downloads and verifies the published release tarball (or installs a local
# archive), runs the bundled verified installer, exposes the `aiuo-host`
# command, and starts it in the background (systemd when available, otherwise
# a detached background daemon).
set -euo pipefail

REPO="${AIUO_HOST_REPO:-vastsa/PI-Desktop}"
VERSION="${AIUO_HOST_VERSION:-}"
ARCHIVE="${AIUO_HOST_ARCHIVE:-}"
MIRROR="${AIUO_HOST_MIRROR:-}"
INSTALL_DIR="${AIUO_HOST_INSTALL_DIR:-$HOME/.aiuo-host/runtime}"
DATA_DIR="${AIUO_HOST_DATA_DIR:-$HOME/.aiuo-host/data}"
BIN_DIR="${AIUO_HOST_BIN_DIR:-}"
PUBLIC_URL="${AIUO_HOST_PUBLIC_URL:-}"
SERVICE_MODE="auto" # auto | systemd | none
START_SERVICE=1
STABLE_ONLY=0
FORCE_INSTALL=0
BIND_HOST="0.0.0.0"
BIND_PORT="9443"
BROWSE_ROOT="$HOME"
HOST_SET=0
PORT_SET=0
PUBLIC_URL_SET=0
BROWSE_ROOT_SET=0
SERVICE_MODE_SET=0
if [ -n "${AIUO_HOST_PUBLIC_URL:-}" ]; then PUBLIC_URL_SET=1; fi

usage() {
  cat <<'EOF'
Usage: install-aiuo-host.sh [options]

Options:
  --version <ver>       Install a specific release version (e.g. 0.26.0-beta.7)
  --stable-only         Query only GitHub /releases/latest (skip prereleases)
  --archive <file>      Install from a local aiuo-host-*.tar.gz (offline mode)
  --mirror <prefix>     GitHub download mirror prefix (e.g. https://v6.gh-proxy.org/)
  --install-dir <dir>   Runtime install directory (default: ~/.aiuo-host/runtime)
  --data-dir <dir>      Data directory (default: ~/.aiuo-host/data)
  --bin-dir <dir>       Command directory (default: ~/.local/bin, or /usr/local/bin for root)
  --host <addr>         Bind address (default: 0.0.0.0)
  --port <port>         Listen port (default: 9443)
  --public-url <url>    Public HTTPS domain/URL behind a reverse proxy or Cloudflare Tunnel
  --browse-root <dir>   Folder picker root (default: $HOME)
  --systemd             Require systemd service setup (default: auto systemd or background daemon)
  --no-service          Install the command only; do not configure or start a background service
  --no-systemd          Alias for --no-service
  --no-start            Configure systemd unit without starting it
  --force               Re-download and reinstall even if the same version is installed
  -h, --help            Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)     VERSION="${2:?missing value for --version}"; shift 2 ;;
    --stable-only) STABLE_ONLY=1; shift ;;
    --archive)     ARCHIVE="${2:?missing value for --archive}"; shift 2 ;;
    --mirror)      MIRROR="${2:?missing value for --mirror}"; shift 2 ;;
    --install-dir) INSTALL_DIR="${2:?missing value for --install-dir}"; shift 2 ;;
    --data-dir)    DATA_DIR="${2:?missing value for --data-dir}"; shift 2 ;;
    --bin-dir)     BIN_DIR="${2:?missing value for --bin-dir}"; shift 2 ;;
    --systemd)     SERVICE_MODE="systemd"; SERVICE_MODE_SET=1; shift ;;
    --no-service|--no-systemd) SERVICE_MODE="none"; SERVICE_MODE_SET=1; shift ;;
    --host)        BIND_HOST="${2:?missing value for --host}"; HOST_SET=1; shift 2 ;;
    --port)        BIND_PORT="${2:?missing value for --port}"; PORT_SET=1; shift 2 ;;
    --public-url)  PUBLIC_URL="${2:?missing value for --public-url}"; PUBLIC_URL_SET=1; shift 2 ;;
    --browse-root) BROWSE_ROOT="${2:?missing value for --browse-root}"; BROWSE_ROOT_SET=1; shift 2 ;;
    --no-start)    START_SERVICE=0; shift ;;
    --force)       FORCE_INSTALL=1; shift ;;
    -h|--help)     usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 1 ;;
  esac
done

log()  { printf '[aiuo-host] %s\n' "$*"; }
warn() { printf '[aiuo-host] WARN: %s\n' "$*" >&2; }
die()  { printf '[aiuo-host] ERROR: %s\n' "$*" >&2; exit 1; }

sh_quote() {
  printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"
}

# Preserve previous install options on upgrade unless explicitly overridden.
INSTALL_ENV_FILE="${DATA_DIR}/aiuo-host/install.env"
load_saved_install_env() {
  [ -f "$INSTALL_ENV_FILE" ] || return 0
  local key val
  while IFS='=' read -r key val || [ -n "$key" ]; do
    case "$key" in
      BIND_HOST)    if [ "$HOST_SET" -eq 0 ] && [ -n "$val" ]; then BIND_HOST="$val"; fi ;;
      BIND_PORT)    if [ "$PORT_SET" -eq 0 ] && [ -n "$val" ]; then BIND_PORT="$val"; fi ;;
      PUBLIC_URL)   if [ "$PUBLIC_URL_SET" -eq 0 ]; then PUBLIC_URL="$val"; fi ;;
      BROWSE_ROOT)  if [ "$BROWSE_ROOT_SET" -eq 0 ] && [ -n "$val" ]; then BROWSE_ROOT="$val"; fi ;;
      SERVICE_MODE) if [ "$SERVICE_MODE_SET" -eq 0 ] && [ -n "$val" ]; then SERVICE_MODE="$val"; fi ;;
    esac
  done <"$INSTALL_ENV_FILE"
  return 0
}
save_install_env() {
  local dir="${DATA_DIR}/aiuo-host"
  mkdir -p "$dir"
  chmod 700 "$dir"
  local file="${dir}/install.env"
  {
    printf 'BIND_HOST=%s\n' "$BIND_HOST"
    printf 'BIND_PORT=%s\n' "$BIND_PORT"
    printf 'PUBLIC_URL=%s\n' "$PUBLIC_URL"
    printf 'BROWSE_ROOT=%s\n' "$BROWSE_ROOT"
    printf 'SERVICE_MODE=%s\n' "$SERVICE_MODE"
  } >"$file"
  chmod 600 "$file"
}
load_saved_install_env

case "$BIND_PORT" in
  ''|*[!0-9]*) die "Invalid --port: ${BIND_PORT}" ;;
esac
[ "$BIND_PORT" -ge 0 ] && [ "$BIND_PORT" -le 65535 ] || die "Invalid --port: ${BIND_PORT} (must be 0-65535)."

if [ -n "$PUBLIC_URL" ]; then
  case "$PUBLIC_URL" in
    http://*|HTTP://*|ws://*|WS://*|*[[:space:]]*)
      die "Invalid --public-url: ${PUBLIC_URL} (use an HTTPS domain or URL, e.g. https://pi.example.com)."
      ;;
  esac
fi

# 1. OS & Arch check
[ "$(uname -s)" = "Linux" ] || die "Only Linux servers are supported (got: $(uname -s))."

case "$(uname -m)" in
  x86_64|amd64)  ARCH="x64" ;;
  aarch64|arm64) ARCH="arm64" ;;
  *) die "Unsupported architecture: $(uname -m) (only x64 and arm64 are supported)." ;;
esac

if [ "$(id -u)" -eq 0 ]; then
  warn "Running as root is not recommended; prefer a regular user account."
  BIN_DIR="${BIN_DIR:-/usr/local/bin}"
else
  BIN_DIR="${BIN_DIR:-$HOME/.local/bin}"
fi

# 2. Check glibc >= 2.35
check_glibc() {
  local raw ver major minor
  raw="$(getconf GNU_LIBC_VERSION 2>/dev/null || ldd --version 2>/dev/null | head -n 1 || true)"
  ver="$(printf '%s\n' "$raw" | grep -oE '[0-9]+\.[0-9]+' | tail -n 1 || true)"
  if [ -z "$ver" ]; then
    warn "Could not detect glibc version; aiuo-host requires glibc >= 2.35."
    return 0
  fi
  major="${ver%%.*}"
  minor="${ver#*.}"
  if [ "$major" -lt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -lt 35 ]; }; then
    die "glibc $ver is too old; aiuo-host requires glibc >= 2.35 (Ubuntu 22.04+ / Debian 12+ / Fedora 36+)."
  fi
  log "Detected Linux ${ARCH} (glibc ${ver})."
}
check_glibc

# 3. Check required CLI tools
command -v tar >/dev/null 2>&1 || die "tar is required."
command -v flock >/dev/null 2>&1 || die "flock (util-linux) is required."
if command -v sha256sum >/dev/null 2>&1; then
  SHA_CMD="sha256sum"
elif command -v shasum >/dev/null 2>&1; then
  SHA_CMD="shasum -a 256"
else
  die "sha256sum or shasum is required."
fi

fetch() {
  local url="$1" out="$2" show_progress="${3:-0}"
  if command -v curl >/dev/null 2>&1; then
    if [ "$show_progress" -eq 1 ] && [ -t 2 ]; then
      curl -fL --progress-bar --retry 3 --connect-timeout 15 -o "$out" "$url"
    else
      curl -fsSL --retry 3 --connect-timeout 15 -o "$out" "$url"
    fi
  elif command -v wget >/dev/null 2>&1; then
    if [ "$show_progress" -eq 1 ] && [ -t 2 ]; then
      wget --show-progress -O "$out" "$url"
    else
      wget -qO "$out" "$url"
    fi
  else
    die "curl or wget is required."
  fi
}

fetch_text() {
  local url="$1"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --connect-timeout 15 -H "Accept: application/vnd.github+json" "$url"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO- --header="Accept: application/vnd.github+json" "$url"
  else
    die "curl or wget is required."
  fi
}

apply_mirror() {
  local url="$1"
  if [ -n "$MIRROR" ]; then
    printf '%s/%s' "${MIRROR%/}" "$url"
  else
    printf '%s' "$url"
  fi
}

download_verified_asset() {
  local asset_url="$1"
  local sha_url="${asset_url}.sha256"
  local archive_name archive_path sha_path expected actual
  archive_name="$(basename "$asset_url")"
  archive_path="${TMP_DIR}/${archive_name}"
  sha_path="${archive_path}.sha256"

  log "Downloading ${archive_name}..."
  fetch "$(apply_mirror "$asset_url")" "$archive_path" 1 || return 1
  fetch "$(apply_mirror "$sha_url")" "$sha_path" 0 || return 1

  log "Verifying SHA-256..."
  expected="$(awk '{print tolower($1)}' "$sha_path" | head -n 1)"
  printf '%s\n' "$expected" | grep -qE '^[0-9a-f]{64}$' || die "Invalid SHA-256 file downloaded for ${archive_name}."
  actual="$($SHA_CMD "$archive_path" | awk '{print tolower($1)}')"
  [ "$expected" = "$actual" ] || die "SHA-256 verification failed for ${archive_name}."
  ARCHIVE_PATH="$archive_path"
}

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT
chmod 700 "$TMP_DIR"

installed_version() {
  local pkg="${INSTALL_DIR}/current/package.json"
  [ -f "$pkg" ] || return 0
  sed -n 's/^[[:space:]]*"version"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$pkg" | head -n 1
}

runtime_launcher_ready() {
  [ -x "${INSTALL_DIR}/current/bin/aiuo-host" ] || [ -x "${INSTALL_DIR}/current/bin/pi-host" ]
}

# 4. Obtain and verify archive
SKIP_RUNTIME_INSTALL=0
CURRENT_VER="$(installed_version)"
if [ -n "$ARCHIVE" ]; then
  [ -f "$ARCHIVE" ] || die "Archive not found: $ARCHIVE"
  ARCHIVE_PATH="$(cd -- "$(dirname -- "$ARCHIVE")" && pwd -P)/$(basename -- "$ARCHIVE")"
  if [ -f "${ARCHIVE_PATH}.sha256" ]; then
    log "Verifying local archive checksum..."
    expected="$(awk '{print tolower($1)}' "${ARCHIVE_PATH}.sha256" | head -n 1)"
    printf '%s\n' "$expected" | grep -qE '^[0-9a-f]{64}$' || die "Invalid SHA-256 file: ${ARCHIVE_PATH}.sha256"
    actual="$($SHA_CMD "$ARCHIVE_PATH" | awk '{print tolower($1)}')"
    [ "$expected" = "$actual" ] || die "SHA-256 mismatch for $ARCHIVE_PATH"
  else
    warn "No .sha256 file beside $ARCHIVE_PATH; skipping outer archive checksum (internal SHA256SUMS will still be verified)."
  fi
else
  if [ -n "$VERSION" ]; then
    ver="${VERSION#v}"
    if [ "$FORCE_INSTALL" -eq 0 ] && [ "$CURRENT_VER" = "$ver" ] && runtime_launcher_ready; then
      log "aiuo-host v${ver} is already installed (pass --force to reinstall)."
      SKIP_RUNTIME_INSTALL=1
    else
      primary_url="https://github.com/${REPO}/releases/download/v${ver}/aiuo-host-${ver}-linux-${ARCH}.tar.gz"
      legacy_url="https://github.com/${REPO}/releases/download/v${ver}/pi-host-${ver}-linux-${ARCH}.tar.gz"
      if ! download_verified_asset "$primary_url"; then
        warn "aiuo-host-${ver} asset not found; trying legacy pi-host-${ver} asset..."
        download_verified_asset "$legacy_url" || die "Download failed for version ${ver}."
      fi
    fi
  else
    api_url="https://api.github.com/repos/${REPO}/releases?per_page=20"
    [ "$STABLE_ONLY" -eq 1 ] && api_url="https://api.github.com/repos/${REPO}/releases/latest"
    log "Querying GitHub releases (${REPO})..."
    releases_json="$(fetch_text "$api_url")" || die "Failed to query GitHub API. Pass --version <ver> or --archive <file>."
    repo_re="$(printf '%s' "$REPO" | sed 's/[.[\*^$()+?{|]/\\&/g')"
    ASSET_URL="$(printf '%s\n' "$releases_json" \
      | grep -oE "https://github\.com/${repo_re}/releases/download/[^\"[:space:]]+/aiuo-host-[^\"[:space:]]+-linux-${ARCH}\.tar\.gz" \
      | head -n 1 || true)"
    if [ -z "$ASSET_URL" ]; then
      ASSET_URL="$(printf '%s\n' "$releases_json" \
        | grep -oE "https://github\.com/${repo_re}/releases/download/[^\"[:space:]]+/pi-host-[^\"[:space:]]+-linux-${ARCH}\.tar\.gz" \
        | head -n 1 || true)"
    fi
    [ -n "$ASSET_URL" ] || die "No aiuo-host Linux ${ARCH} release asset found. Pass --version <ver> or --archive <file>."
    target_ver="$(basename "$ASSET_URL" | sed -E "s/^(aiuo|pi)-host-(.+)-linux-${ARCH}\.tar\.gz$/\2/")"
    if [ "$FORCE_INSTALL" -eq 0 ] && [ -n "$target_ver" ] && [ "$CURRENT_VER" = "$target_ver" ] && runtime_launcher_ready; then
      log "aiuo-host v${target_ver} is already installed (pass --force to reinstall)."
      SKIP_RUNTIME_INSTALL=1
    else
      download_verified_asset "$ASSET_URL" || die "Download failed: $ASSET_URL"
    fi
  fi
fi

# 5. Extract and run bundled verified installer
mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$BIN_DIR"
chmod 700 "$DATA_DIR"
INSTALL_DIR="$(cd -- "$INSTALL_DIR" && pwd -P)"
DATA_DIR="$(cd -- "$DATA_DIR" && pwd -P)"
BIN_DIR="$(cd -- "$BIN_DIR" && pwd -P)"
if [ -d "$BROWSE_ROOT" ]; then
  BROWSE_ROOT="$(cd -- "$BROWSE_ROOT" && pwd -P)"
elif [ "$SERVICE_MODE" != "none" ]; then
  die "--browse-root directory does not exist: ${BROWSE_ROOT}"
fi

if [ "$SKIP_RUNTIME_INSTALL" -eq 0 ]; then
  EXTRACT_DIR="${TMP_DIR}/extract"
  mkdir -p "$EXTRACT_DIR"
  tar -xzf "$ARCHIVE_PATH" -C "$EXTRACT_DIR"

  INSTALLER="$(find "$EXTRACT_DIR" -maxdepth 2 -type f -name install.sh | head -n 1 || true)"
  [ -n "$INSTALLER" ] || die "Bundled install.sh not found in archive."

  log "Installing runtime into ${INSTALL_DIR}..."
  AIUO_HOST_INSTALL_DIR="$INSTALL_DIR" PI_HOST_INSTALL_DIR="$INSTALL_DIR" sh "$INSTALLER"
fi

if [ -x "${INSTALL_DIR}/current/bin/aiuo-host" ]; then
  TARGET_BIN="${INSTALL_DIR}/current/bin/aiuo-host"
elif [ -x "${INSTALL_DIR}/current/bin/pi-host" ]; then
  TARGET_BIN="${INSTALL_DIR}/current/bin/pi-host"
else
  die "Installed launcher not found under ${INSTALL_DIR}/current/bin/"
fi

# 6. Create aiuo-host command wrapper
WRAPPER="${BIN_DIR}/aiuo-host"
DATA_DIR_Q="$(sh_quote "$DATA_DIR")"
TARGET_BIN_Q="$(sh_quote "$TARGET_BIN")"
cat >"$WRAPPER" <<EOF
#!/bin/sh
set -eu
if [ -z "\${AIUO_HOST_DATA_DIR:-}" ]; then
  export AIUO_HOST_DATA_DIR=${DATA_DIR_Q}
fi
if [ -z "\${PI_DESKTOP_DATA_DIR:-}" ]; then
  export PI_DESKTOP_DATA_DIR=${DATA_DIR_Q}
fi
exec ${TARGET_BIN_Q} "\$@"
EOF
chmod 755 "$WRAPPER"
log "Installed command: ${WRAPPER}"
save_install_env

# 7. Configure and start background service (systemd by default, or detached daemon fallback)
BACKGROUND_KIND="none"
PID_FILE="${DATA_DIR}/aiuo-host.pid"
LOG_FILE="${DATA_DIR}/aiuo-host.log"

systemd_available() {
  [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1 && systemctl --version >/dev/null 2>&1
}

write_systemd_unit() {
  local unit_path="$1" wanted_by="$2"
  local public_env=""
  if [ -n "$PUBLIC_URL" ]; then
    public_env="$(printf '\nEnvironment="AIUO_HOST_PUBLIC_URL=%s"' "$PUBLIC_URL")"
  fi
  cat >"$unit_path" <<EOF
[Unit]
Description=AIUO Agent Host
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
Environment="AIUO_HOST_DATA_DIR=${DATA_DIR}"
Environment="PI_DESKTOP_DATA_DIR=${DATA_DIR}"${public_env}
ExecStart="${WRAPPER}" --host "${BIND_HOST}" --port "${BIND_PORT}" --browse-root "${BROWSE_ROOT}"
Restart=always
RestartSec=3

[Install]
WantedBy=${wanted_by}
EOF
}

wait_for_admin_socket() {
  local sock="${DATA_DIR}/aiuo-host/admin.sock"
  local i=0
  while [ "$i" -lt 25 ]; do
    [ -S "$sock" ] && return 0
    sleep 0.2
    i=$((i + 1))
  done
  return 1
}

start_detached_daemon() {
  if [ -f "$PID_FILE" ]; then
    local old_pid
    old_pid="$(cat "$PID_FILE" 2>/dev/null || true)"
    if [ -n "$old_pid" ] && kill -0 "$old_pid" 2>/dev/null; then
      if grep -qa "aiuo-host" "/proc/${old_pid}/cmdline" 2>/dev/null; then
        log "Stopping previous background aiuo-host (PID ${old_pid})..."
        kill "$old_pid" 2>/dev/null || true
        local wait_i=0
        while [ "$wait_i" -lt 25 ] && kill -0 "$old_pid" 2>/dev/null; do
          sleep 0.2
          wait_i=$((wait_i + 1))
        done
      fi
    fi
    rm -f "$PID_FILE"
  fi
  if [ "$START_SERVICE" -eq 0 ]; then
    return 0
  fi
  if [ -f "$LOG_FILE" ]; then
    local log_size
    log_size="$(wc -c <"$LOG_FILE" 2>/dev/null | tr -d ' ' || echo 0)"
    if [ "${log_size:-0}" -ge 10485760 ]; then
      mv -f "$LOG_FILE" "${LOG_FILE}.1" 2>/dev/null || true
    fi
  fi
  log "systemd is unavailable; starting aiuo-host as a detached background process..."
  if [ -n "$PUBLIC_URL" ]; then
    AIUO_HOST_DATA_DIR="$DATA_DIR" PI_DESKTOP_DATA_DIR="$DATA_DIR" AIUO_HOST_PUBLIC_URL="$PUBLIC_URL" \
      nohup "$WRAPPER" --host "$BIND_HOST" --port "$BIND_PORT" --browse-root "$BROWSE_ROOT" \
      >>"$LOG_FILE" 2>&1 </dev/null &
  else
    AIUO_HOST_DATA_DIR="$DATA_DIR" PI_DESKTOP_DATA_DIR="$DATA_DIR" \
      nohup "$WRAPPER" --host "$BIND_HOST" --port "$BIND_PORT" --browse-root "$BROWSE_ROOT" \
      >>"$LOG_FILE" 2>&1 </dev/null &
  fi
  local pid=$!
  printf '%s\n' "$pid" >"$PID_FILE"
  sleep 1
  if ! kill -0 "$pid" 2>/dev/null; then
    warn "Background aiuo-host exited early; recent log:"
    tail -n 20 "$LOG_FILE" >&2 || true
    die "Failed to keep aiuo-host running in background."
  fi
  wait_for_admin_socket || true
  if ! kill -0 "$pid" 2>/dev/null; then
    warn "Background aiuo-host exited during startup; recent log:"
    tail -n 20 "$LOG_FILE" >&2 || true
    die "Failed to keep aiuo-host running in background."
  fi
  BACKGROUND_KIND="daemon"
  log "Background daemon running (PID ${pid}), logs: ${LOG_FILE}"
}

if [ "$SERVICE_MODE" != "none" ]; then
  if [ "$(id -u)" -eq 0 ]; then
    if systemd_available; then
      UNIT_PATH="/etc/systemd/system/aiuo-host.service"
      write_systemd_unit "$UNIT_PATH" "multi-user.target"
      systemctl daemon-reload
      systemctl enable aiuo-host.service
      if [ "$START_SERVICE" -eq 1 ]; then
        systemctl restart aiuo-host.service
        sleep 1
        if ! systemctl is-active --quiet aiuo-host.service; then
          warn "aiuo-host.service failed to stay active; recent logs:"
          journalctl -u aiuo-host -n 20 --no-pager >&2 || true
          die "aiuo-host.service is not running."
        fi
        wait_for_admin_socket || true
      fi
      BACKGROUND_KIND="systemd-system"
      if [ "$START_SERVICE" -eq 1 ]; then
        log "Systemd service configured and running: ${UNIT_PATH}"
      else
        log "Systemd service configured (not started): ${UNIT_PATH}"
      fi
    elif [ "$SERVICE_MODE" = "systemd" ]; then
      die "systemd is not running in this environment. Re-run without --systemd to use the background daemon fallback."
    else
      start_detached_daemon
    fi
  else
    if systemd_available && systemctl --user show-environment >/dev/null 2>&1; then
      UNIT_DIR="${HOME}/.config/systemd/user"
      UNIT_PATH="${UNIT_DIR}/aiuo-host.service"
      mkdir -p "$UNIT_DIR"
      write_systemd_unit "$UNIT_PATH" "default.target"
      systemctl --user daemon-reload
      systemctl --user enable aiuo-host.service
      if [ "$START_SERVICE" -eq 1 ]; then
        systemctl --user restart aiuo-host.service
        sleep 1
        if ! systemctl --user is-active --quiet aiuo-host.service; then
          warn "aiuo-host.service failed to stay active; recent logs:"
          journalctl --user -u aiuo-host -n 20 --no-pager >&2 || true
          die "aiuo-host.service is not running."
        fi
        wait_for_admin_socket || true
      fi
      CURRENT_USER="${USER:-$(id -un)}"
      if command -v loginctl >/dev/null 2>&1; then
        loginctl enable-linger "$CURRENT_USER" >/dev/null 2>&1 || true
      fi
      BACKGROUND_KIND="systemd-user"
      if [ "$START_SERVICE" -eq 1 ]; then
        log "User systemd service configured and running: ${UNIT_PATH}"
      else
        log "User systemd service configured (not started): ${UNIT_PATH}"
      fi
      if [ ! -f "/var/lib/systemd/linger/${CURRENT_USER}" ]; then
        log "To keep running after SSH logout, run once: sudo loginctl enable-linger \"\$USER\""
      fi
    elif [ "$SERVICE_MODE" = "systemd" ]; then
      die "User systemd bus is not available in this session. Re-run without --systemd to use the background daemon fallback."
    else
      start_detached_daemon
    fi
  fi
fi

# 8. PATH check & next steps
case ":${PATH}:" in
  *":${BIN_DIR}:"*) ;;
  *)
    warn "${BIN_DIR} is not in your PATH. Add this to ~/.bashrc or ~/.zshrc:"
    printf '  export PATH="%s:$PATH"\n' "$BIN_DIR"
    ;;
esac

printf '\n'
log "Done! Quick commands:"
case "$BACKGROUND_KIND" in
  systemd-system)
    log "  Generate pairing code : aiuo-host pair"
    log "  Check service status  : systemctl status aiuo-host"
    log "  Check service logs    : journalctl -u aiuo-host -f"
    ;;
  systemd-user)
    log "  Generate pairing code : aiuo-host pair"
    log "  Check service status  : systemctl --user status aiuo-host"
    log "  Check service logs    : journalctl --user -u aiuo-host -f"
    ;;
  daemon)
    log "  Generate pairing code : aiuo-host pair"
    log "  Check daemon logs     : tail -f ${LOG_FILE}"
    log "  Stop daemon           : kill \$(cat ${PID_FILE})"
    ;;
  *)
    log "  Start host            : aiuo-host --host ${BIND_HOST} --port ${BIND_PORT}"
    log "  Generate pairing code : aiuo-host pair"
    ;;
esac
