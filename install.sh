#!/bin/sh
# Observer Agent installer for Linux and macOS.
#
#   curl -fsSL https://use.observer/install.sh | AGENT_KEY=obs_live_... sh
#   curl -fsSL https://use.observer/install.sh | sh -s -- --version 1.7.3
#
# Without AGENT_KEY it asks for the key on the terminal (input hidden).
# Create the agent in Observer first (Agents, Add agent) to get its key.
#
# What it does:
#   - downloads the agent binary for this machine from the GitHub release,
#     checks it against SHA256SUMS.txt, and installs it to <prefix>/observer-agent;
#   - Linux with systemd: creates the system user observer-agent, writes
#     /etc/observer-agent/agent.env (mode 0600) and the observer-agent service,
#     and starts it;
#   - macOS: writes a LaunchAgent (~/Library/LaunchAgents/use.observer.agent.plist)
#     and loads it;
#   - anywhere else (no systemd): installs the binary and prints how to run it.
# Running it again upgrades the binary and restarts the service. It keeps the
# existing key unless you give a new one.
#
# Flags:
#   --version <X.Y.Z>   install this release (default: the latest)
#   --cloud-url <url>   Observer Cloud address (default: https://use.observer)
#   --prefix <dir>      binary directory (default: /usr/local/bin)
#   --no-service        install the binary only
#   --uninstall         remove the binary, the service and its files
#   --dry-run           print every action, write nothing
#   --print-unit        print the systemd unit or launchd plist it would write, then exit
#   -h, --help          this help
#
# Environment:
#   AGENT_KEY                  the agent key
#   OBSERVER_INSTALL_BASE_URL  TEST ONLY. Replaces
#                              https://github.com/useobserver/agent/releases so
#                              the installer's tests can serve fake releases
#                              from a local server. The script stops unless
#                              OBSERVER_INSTALL_TEST_MODE=1 is set too.
#                              Never set either otherwise.
#
# Exit codes: 0 done, 1 error, 2 unsupported platform.

set -eu

RELEASES="https://github.com/useobserver/agent/releases"
# The override replaces the host of both the binary and its checksum file, so it
# is honoured only when a second variable says this is a test run.
if [ -n "${OBSERVER_INSTALL_BASE_URL:-}" ]; then
  if [ "${OBSERVER_INSTALL_TEST_MODE:-}" = "1" ]; then
    RELEASES="$OBSERVER_INSTALL_BASE_URL"
  else
    printf '%s\n' "error: OBSERVER_INSTALL_BASE_URL is for the installer's own tests and is not used unless OBSERVER_INSTALL_TEST_MODE=1 is also set. Unset it to install from GitHub." >&2
    exit 1
  fi
fi
DEFAULT_CLOUD="https://use.observer"
DOCKER_DOCS="https://docs.use.observer/agent/quickstart/install-docker"
LABEL="use.observer.agent"
SVC_USER="observer-agent"
ENV_DIR="/etc/observer-agent"
ENV_FILE="$ENV_DIR/agent.env"
UNIT_FILE="/etc/systemd/system/observer-agent.service"
STATE_DIR="/var/lib/observer-agent"
BUFFER="$STATE_DIR/observer-agent-buffer.db"

version=""
cloud_url="$DEFAULT_CLOUD"
cloud_url_set=0
prefix="/usr/local/bin"
no_service=0
uninstall=0
dry_run=0
print_unit=0
tmp=""

say() { printf '%s\n' "$*"; }
warn() { printf '%s\n' "$*" >&2; }
die() {
  warn "error: $*"
  exit 1
}

usage() {
  cat <<'EOF'
Observer Agent installer for Linux and macOS.

  curl -fsSL https://use.observer/install.sh | AGENT_KEY=obs_live_... sh
  curl -fsSL https://use.observer/install.sh | sh -s -- [flags]

Flags:
  --version <X.Y.Z>   install this release (default: the latest)
  --cloud-url <url>   Observer Cloud address (default: https://use.observer)
  --prefix <dir>      binary directory (default: /usr/local/bin)
  --no-service        install the binary only
  --uninstall         remove the binary, the service and its files
  --dry-run           print every action, write nothing
  --print-unit        print the systemd unit or launchd plist it would write, then exit
EOF
}

cleanup() {
  if [ -n "$tmp" ] && [ -d "$tmp" ]; then rm -rf "$tmp"; fi
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version needs a value"
      version="$2"
      shift 2
      ;;
    --version=*) version="${1#*=}"; shift ;;
    --cloud-url)
      [ $# -ge 2 ] || die "--cloud-url needs a value"
      cloud_url="$2"
      cloud_url_set=1
      shift 2
      ;;
    --cloud-url=*) cloud_url="${1#*=}"; cloud_url_set=1; shift ;;
    --prefix)
      [ $# -ge 2 ] || die "--prefix needs a value"
      prefix="$2"
      shift 2
      ;;
    --prefix=*) prefix="${1#*=}"; shift ;;
    --no-service) no_service=1; shift ;;
    --uninstall) uninstall=1; shift ;;
    --dry-run) dry_run=1; shift ;;
    --print-unit) print_unit=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
done

# Values end up inside quoted env-file lines, XML and shell commands: allow
# only characters that cannot break out of them.
version="${version#v}"
case "$version" in
  *[!0-9A-Za-z.+-]*) die "--version must look like 1.7.3" ;;
esac
case "$cloud_url" in
  http://* | https://*) ;;
  *) die "--cloud-url must start with https:// (or http://)" ;;
esac
case "$cloud_url" in
  *[!A-Za-z0-9._~:/?#@!\&+,\;=%-]*) die "--cloud-url contains characters that are not allowed" ;;
esac
cloud_url="${cloud_url%/}"
# Cleartext carries the agent key and every result. A self-hosted cloud on a
# private network may still use it, so this warns instead of refusing.
case "$cloud_url" in
  http://localhost | http://localhost[:/]* | http://127.0.0.1 | http://127.0.0.1[:/]* | "http://[::1]" | "http://[::1]"[:/]*) ;;
  http://*) warn "warning: --cloud-url uses http://, so the agent key and results cross the network unencrypted. Use https:// unless this is a trusted private network." ;;
esac
case "$prefix" in
  /*) ;;
  *) die "--prefix must be an absolute path" ;;
esac
case "$prefix" in
  *[!A-Za-z0-9._/-]*) die "--prefix contains characters that are not allowed" ;;
esac
prefix="${prefix%/}"
[ -n "$prefix" ] || prefix="/"
bin="${prefix%/}/observer-agent"

# --- platform ----------------------------------------------------------------

os="$(uname -s)"
arch="$(uname -m)"
case "$os-$arch" in
  Linux-x86_64 | Linux-amd64) platform="linux-x64" ;;
  Linux-aarch64 | Linux-arm64) platform="linux-arm64" ;;
  Darwin-arm64) platform="darwin-arm64" ;;
  Darwin-x86_64) platform="darwin-x64" ;;
  *)
    warn "No Observer Agent binary for $os $arch."
    warn "Run the agent with Docker instead: $DOCKER_DOCS"
    exit 2
    ;;
esac
asset="observer-agent-$platform"
case "$platform" in
  darwin-*) family="macos" ;;
  *) family="linux" ;;
esac

if [ "$family" = "linux" ] && [ -d /run/systemd/system ] && command -v systemctl >/dev/null 2>&1; then
  has_systemd=1
else
  has_systemd=0
fi

home="${HOME:-}"
plist="$home/Library/LaunchAgents/$LABEL.plist"
work_dir="$home/Library/Application Support/observer-agent"
log_file="$home/Library/Logs/observer-agent.log"

# --- unit and plist (byte-identical to the console's generators in
# apps/web/lib/agent-snippets.ts: systemdUnit() and launchdPlist();
# apps/web/tests/compat-install-sh.test.ts checks it) -------------------------

xml_escape() {
  printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g'
}

systemd_unit() {
  cat <<EOF
[Unit]
Description=Observer Agent
After=network-online.target
Wants=network-online.target

[Service]
User=$SVC_USER
EnvironmentFile=$ENV_FILE
ExecStart=$bin
StateDirectory=observer-agent
WorkingDirectory=$STATE_DIR
Restart=always
RestartSec=5
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
LockPersonality=true

[Install]
WantedBy=multi-user.target
EOF
}

# $1: the key, or the literal ${AGENT_KEY} placeholder (--print-unit).
launchd_plist() {
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$bin</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>AGENT_KEY</key>
    <string>$1</string>
    <key>CLOUD_SERVER_URL</key>
    <string>$(xml_escape "$cloud_url")</string>${extra_env:-}
  </dict>
  <key>WorkingDirectory</key>
  <string>$work_dir</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>$log_file</string>
  <key>StandardErrorPath</key>
  <string>$log_file</string>
</dict>
</plist>
EOF
}

# --- helpers -------------------------------------------------------------------

# Run a command as root: directly when root, else through sudo.
as_root() {
  if [ "$(id -u)" = "0" ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    die "this step needs root and sudo is not installed: $*"
  fi
}

# Print the action; run it unless --dry-run.
act() {
  say "+ $*"
  if [ "$dry_run" = "0" ]; then "$@"; fi
}

act_root() {
  say "+ $*"
  if [ "$dry_run" = "0" ]; then as_root "$@"; fi
}

# Downloads are https only; a test run may serve its fake release over file://
# or http://.
fetch_proto="=https"
if [ "${OBSERVER_INSTALL_TEST_MODE:-}" = "1" ]; then fetch_proto="=https,http,file"; fi

fetch() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --retry 2 --proto "$fetch_proto" --proto-redir '=https' -o "$2" "$1"
  elif command -v wget >/dev/null 2>&1; then
    # BusyBox wget (Alpine) has no --https-only; the URL is https there anyway.
    if [ "$fetch_proto" = "=https" ] && wget --help 2>&1 | grep -q -- '--https-only'; then
      wget -q --https-only -O "$2" "$1"
    else
      wget -q -O "$2" "$1"
    fi
  else
    die "curl or wget is required"
  fi
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  elif command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "$1" | awk '{print $1}'
  else
    die "sha256sum or shasum is required to check the download"
  fi
}

asset_url() {
  if [ -n "$version" ]; then
    printf '%s/download/agent-v%s/%s' "$RELEASES" "$version" "$1"
  else
    printf '%s/latest/download/%s' "$RELEASES" "$1"
  fi
}

# Read the key: AGENT_KEY, else a hidden prompt on the terminal. Never echoed.
read_key() {
  key="${AGENT_KEY:-}"
  if [ -z "$key" ]; then
    if ! (: </dev/tty) 2>/dev/null; then
      die "no terminal to ask for the key: set AGENT_KEY (curl ... | AGENT_KEY=obs_live_... sh)"
    fi
    printf 'Agent key (from Observer, Agents, Add agent): ' >/dev/tty
    stty -echo </dev/tty 2>/dev/null || true
    trap 'stty echo </dev/tty 2>/dev/null || true' INT TERM
    IFS= read -r key </dev/tty || key=""
    stty echo </dev/tty 2>/dev/null || true
    trap - INT TERM
    printf '\n' >/dev/tty
  fi
  case "$key" in
    "") die "no agent key given" ;;
    *[!A-Za-z0-9_-]*) die "the agent key contains characters that are not allowed" ;;
  esac
}

# The EnvironmentVariables a plist on stdin sets besides AGENT_KEY and
# CLOUD_SERVER_URL (probe secrets added by hand or with PlistBuddy), as plist
# lines that each start on a new line, values kept escaped as they are. A
# rewrite with a new key puts them back instead of dropping them.
plist_extra_env() {
  awk '
    /<key>EnvironmentVariables<\/key>/ { want = 1; next }
    want && !inside && /<dict>/ { inside = 1; sub(/.*<dict>/, "") }
    inside {
      buf = buf $0
      if (buf ~ /<\/dict>/) { sub(/<\/dict>.*/, "", buf); inside = 0; want = 0 }
    }
    END {
      while (match(buf, /<key>[^<]*<\/key>[ \t]*<string>[^<]*<\/string>/)) {
        pair = substr(buf, RSTART, RLENGTH)
        buf = substr(buf, RSTART + RLENGTH)
        k = pair; sub(/^<key>/, "", k); sub(/<\/key>.*/, "", k)
        v = pair; sub(/.*<string>/, "", v); sub(/<\/string>$/, "", v)
        if (k == "AGENT_KEY" || k == "CLOUD_SERVER_URL") continue
        printf "\n    <key>%s</key>\n    <string>%s</string>", k, v
      }
    }'
}

# Write stdin to a root-owned file with this mode (tmp file, then rename).
write_root_file() {
  _dest="$1"
  _mode="$2"
  _t="$tmp/write.$$"
  (umask 077 && cat >"$_t")
  chmod "$_mode" "$_t"
  as_root mkdir -p "$(dirname "$_dest")"
  as_root cp "$_t" "$_dest.new"
  as_root chmod "$_mode" "$_dest.new"
  as_root mv -f "$_dest.new" "$_dest"
  rm -f "$_t"
}

# --- print-unit ------------------------------------------------------------------

if [ "$print_unit" = "1" ]; then
  if [ "$family" = "macos" ]; then
    # The placeholder, never the key.
    # shellcheck disable=SC2016
    launchd_plist '${AGENT_KEY}'
  else
    systemd_unit
  fi
  exit 0
fi

if [ "$family" = "macos" ] && [ "$(id -u)" = "0" ] && [ "$no_service" = "0" ]; then
  die "on macOS run this as yourself, not root: the agent is a LaunchAgent for your user (the script asks for sudo when it needs it)"
fi

# --- uninstall -------------------------------------------------------------------

if [ "$uninstall" = "1" ]; then
  if [ "$family" = "linux" ]; then
    if [ "$has_systemd" = "1" ] && [ -f "$UNIT_FILE" ]; then
      act_root systemctl disable --now observer-agent || true
      act_root rm -f "$UNIT_FILE"
      act_root systemctl daemon-reload
    fi
    if [ -d "$ENV_DIR" ]; then act_root rm -rf "$ENV_DIR"; fi
    if [ -d "$STATE_DIR" ]; then act_root rm -rf "$STATE_DIR"; fi
    if id "$SVC_USER" >/dev/null 2>&1; then act_root userdel "$SVC_USER" || true; fi
  else
    if [ -f "$plist" ]; then
      act launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
      act rm -f "$plist"
    fi
    if [ -d "$work_dir" ]; then act rm -rf "$work_dir"; fi
    if [ -f "$log_file" ]; then act rm -f "$log_file"; fi
  fi
  if [ -e "$bin" ]; then
    if [ -w "$prefix" ]; then act rm -f "$bin"; else act_root rm -f "$bin"; fi
  fi
  say "Observer Agent removed."
  exit 0
fi

# --- install -----------------------------------------------------------------------

# Which service this run sets up, and whether it needs a key.
mode="binary"
if [ "$no_service" = "0" ]; then
  if [ "$family" = "macos" ]; then
    mode="launchd"
  elif [ "$has_systemd" = "1" ]; then
    mode="systemd"
  fi
fi

upgrade=0
key=""
need_key=0
case "$mode" in
  systemd)
    if [ -f "$UNIT_FILE" ] || [ -f "$ENV_FILE" ]; then upgrade=1; fi
    if [ -n "${AGENT_KEY:-}" ] || [ ! -f "$ENV_FILE" ]; then need_key=1; fi
    ;;
  launchd)
    if [ -f "$plist" ]; then upgrade=1; fi
    if [ -n "${AGENT_KEY:-}" ] || [ ! -f "$plist" ]; then need_key=1; fi
    # A rewrite keeps every other variable the plist sets.
    if [ -f "$plist" ]; then extra_env="$(plist_extra_env <"$plist")"; fi
    ;;
esac
if [ "$need_key" = "1" ]; then
  if [ "$dry_run" = "1" ] && [ -z "${AGENT_KEY:-}" ]; then
    key="dry-run"
  else
    read_key
  fi
fi

if [ "$mode" = "systemd" ] && [ "$(id -u)" != "0" ] && [ "$dry_run" = "0" ]; then
  command -v sudo >/dev/null 2>&1 || die "installing the service needs root: run as root or install sudo"
fi

url="$(asset_url "$asset")"
sums_url="$(asset_url SHA256SUMS.txt)"
say "Observer Agent ${version:-latest} for $platform"

if [ "$dry_run" = "1" ]; then
  say "+ download $url"
  say "+ download $sums_url"
  say "+ check the SHA-256 of $asset against SHA256SUMS.txt"
  say "+ install -m 0755 $asset $bin"
else
  tmp="$(mktemp -d 2>/dev/null || mktemp -d -t observer-agent)"
  trap cleanup EXIT
  trap 'cleanup; exit 1' INT TERM HUP
  fetch "$url" "$tmp/$asset" || die "download failed: $url"
  fetch "$sums_url" "$tmp/SHA256SUMS.txt" || die "download failed: $sums_url"
  expected="$(awk -v a="$asset" '$2 == a || $2 == "*" a { print $1; exit }' "$tmp/SHA256SUMS.txt")"
  [ -n "$expected" ] || die "$asset is not listed in SHA256SUMS.txt"
  actual="$(sha256_of "$tmp/$asset")"
  if [ "$actual" != "$expected" ]; then
    die "checksum mismatch for $asset (expected $expected, got $actual). Nothing was installed."
  fi
  say "Checksum OK."
  chmod 0755 "$tmp/$asset"
  # Same-directory rename: the swap is atomic and a running agent keeps its old file.
  if [ -d "$prefix" ] && [ -w "$prefix" ]; then
    cp "$tmp/$asset" "$bin.new"
    chmod 0755 "$bin.new"
    mv -f "$bin.new" "$bin"
  else
    as_root mkdir -p "$prefix"
    as_root cp "$tmp/$asset" "$bin.new"
    as_root chmod 0755 "$bin.new"
    as_root mv -f "$bin.new" "$bin"
  fi
  say "Installed $bin"
fi

case "$mode" in
  systemd)
    if ! id "$SVC_USER" >/dev/null 2>&1; then
      act_root useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$SVC_USER"
    fi
    if [ "$need_key" = "1" ]; then
      say "+ write $ENV_FILE (mode 0600, AGENT_KEY hidden)"
      if [ "$dry_run" = "0" ]; then
        existing=""
        if [ -f "$ENV_FILE" ]; then existing="$(as_root cat "$ENV_FILE")"; fi
        # A new key replaces only the AGENT_KEY line. The cloud address and the
        # buffer path stay as they are unless --cloud-url is given, and every
        # other line (proxy settings, secret references, debug options) is kept.
        old_url="$(printf '%s\n' "$existing" | grep -m1 '^CLOUD_SERVER_URL=' || true)"
        old_buf="$(printf '%s\n' "$existing" | grep -m1 '^BUFFER_PATH=' || true)"
        rest="$(printf '%s\n' "$existing" | grep -v -e '^AGENT_KEY=' -e '^CLOUD_SERVER_URL=' -e '^BUFFER_PATH=' || true)"
        if [ "$cloud_url_set" = "1" ] || [ -z "$old_url" ]; then old_url="CLOUD_SERVER_URL=\"$cloud_url\""; fi
        [ -n "$old_buf" ] || old_buf="BUFFER_PATH=\"$BUFFER\""
        {
          printf 'AGENT_KEY="%s"\n%s\n%s\n' "$key" "$old_url" "$old_buf"
          if [ -n "$(printf '%s' "$rest" | tr -d '[:space:]')" ]; then printf '%s\n' "$rest"; fi
        } | write_root_file "$ENV_FILE" 0600
      fi
    else
      say "Keeping the key in $ENV_FILE"
    fi
    say "+ write $UNIT_FILE"
    if [ "$dry_run" = "0" ]; then systemd_unit | write_root_file "$UNIT_FILE" 0644; fi
    act_root systemctl daemon-reload
    act_root systemctl enable --now observer-agent
    if [ "$upgrade" = "1" ]; then act_root systemctl restart observer-agent; fi
    say ""
    say "The Observer Agent is running. Logs: journalctl -u observer-agent -f"
    ;;
  launchd)
    act xattr -d com.apple.quarantine "$bin" 2>/dev/null || true
    act mkdir -p "$home/Library/LaunchAgents" "$home/Library/Logs" "$work_dir"
    if [ "$need_key" = "1" ]; then
      if [ "$cloud_url_set" = "0" ] && [ -f "$plist" ]; then
        # A new key keeps the cloud address already in the plist.
        old_url="$(sed -n '/<key>CLOUD_SERVER_URL<\/key>/{n;s|.*<string>\(.*\)</string>.*|\1|p;}' "$plist" | sed -e 's/&lt;/</g' -e 's/&gt;/>/g' -e 's/&amp;/\&/g' | head -n1)"
        if [ -n "$old_url" ]; then cloud_url="$old_url"; fi
      fi
      say "+ write $plist (mode 0600, AGENT_KEY hidden)"
      if [ "$dry_run" = "0" ]; then
        (umask 077 && launchd_plist "$key" >"$plist.new")
        chmod 600 "$plist.new"
        mv -f "$plist.new" "$plist"
      fi
    else
      say "Keeping the key in $plist"
    fi
    act launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
    act launchctl bootstrap "gui/$(id -u)" "$plist"
    say ""
    say "The Observer Agent is running. Logs: tail -f ~/Library/Logs/observer-agent.log"
    ;;
  binary)
    say ""
    if [ "$no_service" = "0" ]; then
      say "No systemd here, so no service was installed."
    fi
    if [ -f /etc/alpine-release ]; then
      say "Alpine: the binary is built against glibc, so install gcompat first (apk add gcompat libstdc++)."
    fi
    say "Run it in the foreground (logs print to the terminal):"
    say "  AGENT_KEY=<your agent key> CLOUD_SERVER_URL=$cloud_url $bin"
    ;;
esac
