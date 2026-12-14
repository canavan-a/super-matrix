#!/usr/bin/env bash
# Install Super Matrix on a plain Linux box (no Nix).
#
#   sudo deploy/install.sh server          # server + web app (needs go, npm)
#   sudo deploy/install.sh server --no-web # server only (needs go)
#   sudo deploy/install.sh relay [TOKEN] [--server URL]
#                                          # relay; TOKEN from the app, URL the server's admin URL.
#                                          # Builds with go, or downloads a relay-v* release
#                                          # binary when go isn't there (or with --download)
#   sudo deploy/install.sh relay [TOKEN] --nix-services
#                                          # and the Nix agent, to run Nix services (needs nix)
#   sudo deploy/install.sh relay [TOKEN] --no-systemd
#                                          # no unit: installs supermatrix-relay-start, which runs
#                                          # it in the foreground (proot, Termux, containers, WSL).
#                                          # The default where systemd isn't running
#   sudo deploy/install.sh client          # the supermatrix CLI for SSH deployments (needs go)
#   sudo deploy/install.sh forward NAME HOST [--listen ADDR] [TOKEN]
#                                          # a service keeping a local port open to HOST
#                                          # (an SSH deployment); TOKEN is one of its API tokens
#
# Re-running upgrades the binaries and keeps existing config and secrets.
# Builds from this checkout, so `git pull` first to upgrade.
#
# The relay installs without a checkout too, from a release binary:
#   curl -fsSL https://raw.githubusercontent.com/canavan-a/super-matrix/main/deploy/install.sh \
#     | sudo bash -s relay smr_… --server https://matrix.example.com
set -euo pipefail

gh_repo=canavan-a/super-matrix
# Empty when piped into bash: then the relay is downloaded, with its example config.
repo=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "$(dirname "${BASH_SOURCE[0]}")/relay.env.example" ]; then
  repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fi
etc=/etc/supermatrix
bin=/usr/local/bin

die() { echo "error: $*" >&2; exit 1; }
need() { command -v "$1" >/dev/null || die "$1 is required ($2)"; }

[ "$(id -u)" -eq 0 ] || die "run as root (sudo)"
usage="usage: install.sh server [--no-web] | relay [TOKEN] [--server URL] [--nix-services | --no-systemd] [--download] | client | forward NAME HOST [--listen ADDR] [TOKEN]"
[ $# -ge 1 ] || die "$usage"
if [ "$1" != relay ]; then
  [ -n "$repo" ] || die "only the relay installs without a checkout: git clone https://github.com/$gh_repo"
  need go "https://go.dev/dl/, 1.26+"
  [ "$1" = client ] || need systemctl "systemd"
fi

build() {
  echo "building $1…"
  (cd "$repo/server" && CGO_ENABLED=0 go build -buildvcs=false -o "$bin/$1.new" "./cmd/$1")
  chmod 0755 "$bin/$1.new"
  mv -f "$bin/$1.new" "$bin/$1"
}

# Downloads the newest relay-v* release's supermatrix-relay for this machine
# (or SUPERMATRIX_RELAY_VERSION's, e.g. relay-v0.2.0), checked against its SHA256SUMS.
download_relay() {
  need curl "to download the relay"
  need sha256sum "to check the download"
  local arch tag tmp
  case "$(uname -m)" in
  x86_64 | amd64) arch=amd64 ;;
  aarch64 | arm64) arch=arm64 ;;
  armv7l | armv8l) arch=armv7 ;;
  *) die "no relay release for $(uname -m): install Go and re-run without --download" ;;
  esac
  tag="${SUPERMATRIX_RELAY_VERSION:-}"
  if [ -z "$tag" ]; then
    tag="$(curl -fsSL "https://api.github.com/repos/$gh_repo/releases?per_page=100" |
      grep -o '"tag_name": *"relay-v[^"]*"' | head -n 1 | sed 's/.*"\(relay-v[^"]*\)"/\1/')" || true
    [ -n "$tag" ] || die "couldn't find a relay-v* release of $gh_repo; build it instead: install Go, then deploy/install.sh relay from a checkout"
  fi
  echo "downloading supermatrix-relay $tag (linux-$arch)…"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/supermatrix-relay-linux-$arch" \
    "https://github.com/$gh_repo/releases/download/$tag/supermatrix-relay-linux-$arch" || die "download failed"
  curl -fsSL -o "$tmp/SHA256SUMS" \
    "https://github.com/$gh_repo/releases/download/$tag/SHA256SUMS" || die "couldn't download $tag's SHA256SUMS"
  (cd "$tmp" && grep " supermatrix-relay-linux-$arch\$" SHA256SUMS | sha256sum -c --quiet -) ||
    die "the download doesn't match $tag's SHA256SUMS"
  install -m 0755 "$tmp/supermatrix-relay-linux-$arch" "$bin/supermatrix-relay.new"
  mv -f "$bin/supermatrix-relay.new" "$bin/supermatrix-relay"
  rm -rf "$tmp"
}

# A file from deploy/: this checkout's, or main's on GitHub when piped.
deploy_file() {
  if [ -n "$repo" ]; then
    cat "$repo/deploy/$1"
  else
    curl -fsSL "https://raw.githubusercontent.com/$gh_repo/main/deploy/$1" || die "couldn't download deploy/$1"
  fi
}

install -d -m 0755 "$etc" "$bin"

# quic-go wants larger UDP socket buffers than most kernels default to.
udp_buffers() {
  printf 'net.core.rmem_max=7500000\nnet.core.wmem_max=7500000\n' > /etc/sysctl.d/60-supermatrix-quic.conf
  sysctl -q -p /etc/sysctl.d/60-supermatrix-quic.conf || true
}

case "$1" in
server)
  web=1
  [ "${2:-}" = "--no-web" ] && web=0
  build supermatrix-server
  udp_buffers
  build supermatrix-admin

  if [ "$web" = 1 ]; then
    need npm "Node.js 22+, or pass --no-web"
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    echo "building the web app…"
    cp -r "$repo/app/." "$tmp/"
    (cd "$tmp" && npm ci --no-audit --no-fund && npm run build:web)
    install -d -m 0755 /usr/local/share/supermatrix
    rm -rf /usr/local/share/supermatrix/web.new
    cp -r "$tmp/dist" /usr/local/share/supermatrix/web.new
    rm -rf /usr/local/share/supermatrix/web
    mv /usr/local/share/supermatrix/web.new /usr/local/share/supermatrix/web
  fi

  if ! id supermatrix >/dev/null 2>&1; then
    useradd --system --home-dir /var/lib/supermatrix --shell /usr/sbin/nologin supermatrix
  fi
  if [ ! -f "$etc/server.env" ]; then
    install -m 0640 "$repo/deploy/server.env.example" "$etc/server.env"
    [ "$web" = 1 ] || sed -i 's|^SUPERMATRIX_STATIC_DIR=|#SUPERMATRIX_STATIC_DIR=|' "$etc/server.env"
    fresh_env=1
  fi
  if [ ! -f "$etc/root-password" ]; then
    umask 077
    pw="$(head -c 18 /dev/urandom | base64 | tr -d '/+=')"
    printf '%s\n' "$pw" > "$etc/root-password"
    chmod 0600 "$etc/root-password"
    echo
    echo "root password (also in $etc/root-password): $pw"
  fi
  install -m 0644 "$repo/deploy/supermatrix-server.service" /etc/systemd/system/
  systemctl daemon-reload
  if [ "${fresh_env:-0}" = 1 ]; then
    echo
    echo "Edit $etc/server.env (admin host, base domain), then:"
    echo "  systemctl enable --now supermatrix-server"
  else
    systemctl try-restart supermatrix-server || true
    echo "upgraded; supermatrix-server restarted if it was running"
  fi
  echo
  echo "DNS: A/AAAA records for the admin host and *.<base domain> → this machine."
  echo "Open 80/tcp and 443/tcp (Let's Encrypt, visitors, relays) and 443/udp (relays over QUIC)."
  ;;

relay)
  token="" nixsvc=0 nosystemd=0 download=0 server=""
  shift
  while [ $# -gt 0 ]; do
    case "$1" in
    --nix-services) nixsvc=1 ;;
    --no-systemd) nosystemd=1 ;;
    --download) download=1 ;;
    --server)
      server="${2:-}"
      [[ "$server" =~ ^https?://[^[:space:]\|]+$ ]] || die "--server needs the server's admin URL, like https://matrix.example.com"
      shift
      ;;
    -*) die "$usage" ;;
    *) token="$1" ;;
    esac
    shift
  done
  if [ "$nosystemd" = 0 ] && [ ! -d /run/systemd/system ]; then
    echo "systemd isn't running here: installing without a unit (as --no-systemd)."
    nosystemd=1
  fi
  if [ "$nixsvc" = 1 ]; then
    [ "$nosystemd" = 0 ] || die "Nix services need systemd as the init system"
    need nix "https://nixos.org/download, with the daemon (multi-user install)"
  fi
  if [ "$download" = 1 ] || [ -z "$repo" ] || ! command -v go >/dev/null; then
    download_relay
  else
    build supermatrix-relay
  fi
  # proot and containers can't set kernel limits; quic-go only warns about them.
  [ "$nosystemd" = 1 ] || udp_buffers
  if [ ! -f "$etc/relay.env" ]; then
    deploy_file relay.env.example > "$etc/relay.env"
    chmod 0644 "$etc/relay.env"
    fresh_env=1
  fi
  if [ -n "$server" ]; then
    sed -i "s|^#\{0,1\}SUPERMATRIX_SERVER_URL=.*|SUPERMATRIX_SERVER_URL=${server%/}|" "$etc/relay.env"
  fi
  if [ -n "$token" ]; then
    umask 077
    printf '%s\n' "$token" > "$etc/relay-token"
    chmod 0600 "$etc/relay-token"
  fi
  [ -f "$etc/relay-token" ] || echo "Put the relay token from the app in $etc/relay-token (or re-run with it)."
  next="Ready. Start it with:"
  if grep -q '^SUPERMATRIX_SERVER_URL=https://matrix.example.com$' "$etc/relay.env" ||
    ! grep -q '^SUPERMATRIX_SERVER_URL=.' "$etc/relay.env"; then
    next="Set SUPERMATRIX_SERVER_URL in $etc/relay.env (or re-run with --server URL), then:"
  fi

  if [ "$nosystemd" = 1 ]; then
    cat > "$bin/supermatrix-relay-start" <<'START'
#!/bin/sh
# Installed by deploy/install.sh relay --no-systemd: runs the relay in the
# foreground, as the systemd unit would, and starts it again if it stops.
# Ctrl-C, or closing the terminal, stops it.
set -a
. /etc/supermatrix/relay.env
set +a
export SUPERMATRIX_RELAY_TOKEN_FILE=/etc/supermatrix/relay-token
# No systemd, so no Nix agent: Nix services stay off.
export SUPERMATRIX_NIX_SOCKET="${SUPERMATRIX_NIX_SOCKET:-off}"
[ -n "${SUPERMATRIX_SERVER_URL:-}" ] || { echo "set SUPERMATRIX_SERVER_URL in /etc/supermatrix/relay.env" >&2; exit 1; }
[ -s "$SUPERMATRIX_RELAY_TOKEN_FILE" ] || { echo "put the relay token from the app in $SUPERMATRIX_RELAY_TOKEN_FILE" >&2; exit 1; }
trap 'exit 0' INT TERM HUP
while :; do
  /usr/local/bin/supermatrix-relay
  echo "supermatrix-relay stopped (exit $?); starting it again in 2s (Ctrl-C to quit)" >&2
  sleep 2
done
START
    chmod 0755 "$bin/supermatrix-relay-start"
    echo
    echo "$next"
    echo "  supermatrix-relay-start"
    echo "Nothing starts it for you: it runs while that terminal stays open."
    exit 0
  fi

  deploy_file supermatrix-relay.service > /etc/systemd/system/supermatrix-relay.service
  chmod 0644 /etc/systemd/system/supermatrix-relay.service
  if [ "$nixsvc" = 1 ]; then
    getent group supermatrix-nix >/dev/null || groupadd --system supermatrix-nix
    deploy_file supermatrix-nix-agent.service > /etc/systemd/system/supermatrix-nix-agent.service
    chmod 0644 /etc/systemd/system/supermatrix-nix-agent.service
    install -d -m 0755 /etc/systemd/system/supermatrix-relay.service.d
    printf '# Installed by deploy/install.sh relay --nix-services: the relay may use the Nix agent.\n[Service]\nSupplementaryGroups=supermatrix-nix\n' \
      > /etc/systemd/system/supermatrix-relay.service.d/nix-services.conf
    install -d -m 0700 "$etc/nix-services"
    systemctl daemon-reload
    systemctl enable supermatrix-nix-agent >/dev/null 2>&1 || true
    systemctl restart supermatrix-nix-agent
    echo "Nix agent running. Each Nix service's own variables go in $etc/nix-services/<slug>.env."
    echo "It runs services as root: whoever controls your Super Matrix server can run programs here."
    echo "Turn on Nix services for this relay in the app (Relays) to use it."
  fi
  systemctl daemon-reload
  if [ "${fresh_env:-0}" = 1 ]; then
    echo "$next"
    echo "  systemctl enable --now supermatrix-relay"
  else
    systemctl try-restart supermatrix-relay || true
    echo "upgraded; supermatrix-relay restarted if it was running"
  fi
  ;;

client)
  build supermatrix
  echo "installed $bin/supermatrix. In ~/.ssh/config, for each SSH deployment:"
  echo "  Host ssh-box.example.com"
  echo "    ProxyCommand supermatrix access %h"
  ;;

forward)
  [ $# -ge 3 ] || die "$usage"
  name="$2" host="$3" listen="127.0.0.1:2222" token=""
  shift 3
  while [ $# -gt 0 ]; do
    case "$1" in
    --listen) listen="${2:?--listen needs an address}"; shift 2 ;;
    *) token="$1"; shift ;;
    esac
  done
  [[ "$name" =~ ^[A-Za-z0-9_-]+$ ]] || die "NAME: letters, digits, - and _ only"
  case "$host" in
  http://* | https://*) url="$host" ;;
  *) url="https://$host" ;;
  esac
  build supermatrix
  printf '# Installed by deploy/install.sh forward; see forward.env.example.\nSUPERMATRIX_URL=%s\nSUPERMATRIX_LISTEN=%s\n' "$url" "$listen" > "$etc/forward-$name.env"
  if [ -n "$token" ]; then
    umask 077
    printf '%s\n' "$token" > "$etc/forward-$name-token"
    chmod 0600 "$etc/forward-$name-token"
  fi
  install -m 0644 "$repo/deploy/supermatrix-forward@.service" /etc/systemd/system/
  systemctl daemon-reload
  if [ -f "$etc/forward-$name-token" ]; then
    systemctl enable "supermatrix-forward@$name" >/dev/null 2>&1 || true
    systemctl restart "supermatrix-forward@$name"
    echo "supermatrix-forward@$name: $listen → $url"
  else
    echo "Put an API token for $host (made in the app) in $etc/forward-$name-token, then:"
    echo "  systemctl enable --now supermatrix-forward@$name"
  fi
  ;;

*)
  die "$usage"
  ;;
esac
