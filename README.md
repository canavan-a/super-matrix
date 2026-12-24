# super-matrix

Your own replacement for Cloudflare Tunnels or Pangolin. A small server with a
public address gives each of your services its own hostname and certificate,
with sign-in in front, and reaches them through **relays** that dial out from
wherever the services run. No open ports at home, no third party in the path.

- **Relays dial out.** A relay is one small binary next to your services (a
  home server, a Pi, a laptop). It connects to the server over QUIC, or over a
  WebSocket on networks that block UDP, and needs no inbound ports or public
  IP. The app shows which each relay is on, why, and its round-trip time. Which services it forwards is set
  in the app, not on the device.
- **A deployment is a hostname.** `grafana.example.com` → relay `homelab` →
  `http://127.0.0.1:3000`. HTTP, WebSockets and streaming all pass through;
  `https` targets work too, self-signed ones included if you allow it.
- **SSH too.** An `ssh` deployment (`ssh-box.example.com` → relay → `127.0.0.1:22`)
  is reached with plain `ssh` and the `supermatrix` CLI as its ProxyCommand,
  which opens the deployment's sign-in in your browser first, like
  `cloudflared access ssh`. Or use the browser shell on its hostname. Same auth,
  same port 443.
- **Bridges for anything else.** A bridge carries a TCP or UDP port from one
  relay's network to another's: Postgres on the homelab as `127.0.0.1:5432`
  on the laptop, a game server, syslog, DNS. Or it opens a port on the server
  itself, to the internet (a public bridge). Same relay links, nothing new to
  open between relays.
- **Nix services: the server can run things too.** Define a flake once
  (inline, or a directory in your schema's repo), apply it to relays, and each
  relay's machine builds it and runs it as a systemd unit, with per-relay env,
  live build progress, logs, crash detection, rollback, and teardown when you
  remove it. It's opt-in twice: the machine runs the Nix agent, and the relay
  has Nix services turned on in the app. The app tells you which relays are
  ready, and why not. Details: [`docs/protocol.md`](docs/protocol.md#nix-services).
- **Any number of domains.** Wildcard ones (`*.example.com`, each deployment
  picks a subdomain) and exact ones (`status.foo.org`), managed in the app.
- **A certificate per deployment.** Point a wildcard DNS record at the server
  and each deployment gets its own Let's Encrypt certificate on first use. No
  wildcard certificate, no DNS API keys.
- **Auth in front, per deployment:** a Super Matrix sign-in page (its own
  password, the root password, or both), email codes for a list of addresses,
  HTTP basic auth, API tokens only, or public. API tokens
  (`Authorization: Bearer`, optionally expiring) also get past any of the
  sign-ins, for scripts. An IP allow list works with any of them, and can
  include **IP groups**: named address lists kept in one place and reused
  across deployments and public bridges. Credentials are checked and stripped at the server; the service never
  sees them.
- **A rate limit per deployment**, by client address: a sustained
  requests-per-second or -minute cap, with an optional short burst
  allowance on top. Off by default; over it gets a 429.
- **One root password** manages everything, from the app on Android or the web
  app the server serves.
- **Your data in SQLite** on the server: relays, deployments, bridges, hashed tokens.

## How it works

```
 browser ──https──▶ supermatrix-server ◀══ QUIC, udp/443 ═══ supermatrix-relay ──▶ http://127.0.0.1:3000
                    *.example.com        (or wss, tcp/443)    (dials out)
                    certs, auth, routing
```

The server terminates TLS, finds the deployment by hostname, checks its auth,
and opens a stream to the deployment's relay over its QUIC connection (or
WebSocket). The relay only dials targets the server has assigned it. Details:
[`docs/protocol.md`](docs/protocol.md).

## Layout

```
server/     Go: the server, the relay, an admin CLI and the supermatrix SSH client (one module, SQLite via modernc)
app/        React Native app (Android APK + web), forked from super-chat's
nix/        NixOS modules: services.supermatrix, services.supermatrix-relay and programs.supermatrix
deploy/     systemd units, example config and install.sh for any other Linux; k8s/ manifest
tools/      appart: generates the logo data and launcher icons from art/
art/        the broom (broomledger's logo) and "Super Matrix" in super-chat's lettering
docs/       protocol.md, schema.md (the declarative schema)
release/    APK signing and the guided GitHub release (app-v* tags); client.sh builds the CLI for every platform
```

## Running it

```sh
nix develop          # prints the dev commands
dev-up               # server on http://localhost:8080, TLS off, root password "supermatrix"
run-app-web          # web client on :5173; sign in to http://localhost:8080
run-relay smr_…      # a relay, with the token the app shows when you add one
run-tests            # Go tests, app tests, then a full end-to-end run
```

In dev, deployments are `<name>.localhost:8080`, which browsers resolve to
your machine.

### DNS

At your DNS provider, point the admin host and each domain you add at the
server:

```
matrix.example.com    A     203.0.113.10     # the admin host: API, web app, relays
*.example.com         A     203.0.113.10     # a wildcard domain: any deployment on it
status.foo.org        A     203.0.113.10     # an exact domain: one deployment
```

Domains are added in the app (the globe at the top), as many as you like.
The app shows the records to add and checks each domain resolves to this
server. `SUPERMATRIX_BASE_DOMAIN` (or `baseDomain` in the NixOS module) just
adds the first one.

Ports 80/tcp and 443/tcp must reach the server (Let's Encrypt validates over
them), and 443/udp for relays over QUIC. Without UDP, relays use the WebSocket
on 443/tcp.
Each new deployment uses one certificate from Let's Encrypt's limit of 50 a
week per registered domain; test with staging first.

### On NixOS

```nix
# flake.nix
inputs.super-matrix.url = "github:canavan-a/super-matrix";

# the server's configuration
imports = [ inputs.super-matrix.nixosModules.server ];
services.supermatrix = {
  enable = true;
  adminHost = "matrix.example.com";
  baseDomain = "example.com";
  rootPasswordFile = "/etc/supermatrix/root-password";  # a runtime path, not a Nix path
  # environmentFile = "/etc/supermatrix/env";  # SUPERMATRIX_SMTP_* for email codes
  acmeEmail = "you@example.com";
  # acmeStaging = true;  # while testing
  # quic.enable = false;  # relays then always use the WebSocket
};

# each relay's configuration (the app shows this when you add a relay)
imports = [ inputs.super-matrix.nixosModules.relay ];
services.supermatrix-relay = {
  enable = true;
  serverUrl = "https://matrix.example.com";
  tokenFile = "/etc/supermatrix/relay-token";
  # transport = "websocket";  # default "auto": QUIC, else the WebSocket
  # nixServices.enable = true;  # run Nix services here (as root; see docs/protocol.md)
};
```

Like super-chat, nothing is built as a derivation: an activation script runs
`go build` (and `npm ci && vite build` for the web app) from the flake's
source, so there's no vendorHash or npmDepsHash to keep in sync. The server
runs as its own user with systemd hardening, binding 80/443 through
`CAP_NET_BIND_SERVICE` only. The modules also raise the UDP buffer limits
(`net.core.rmem_max`/`wmem_max`) that quic-go needs to go fast. `supermatrix-admin list` works on the host and
shows how each relay last connected.

### On any other Linux

```sh
git clone https://github.com/canavan-a/super-matrix && cd super-matrix
sudo deploy/install.sh server            # builds; prints a generated root password
sudoedit /etc/supermatrix/server.env     # admin host, base domain
sudo systemctl enable --now supermatrix-server

# on each relay machine (no systemd or no Go: see below)
sudo deploy/install.sh relay smr_…       # the token from the app
# sudo deploy/install.sh relay --nix-services   # also the Nix agent, to run Nix services (needs nix)
sudoedit /etc/supermatrix/relay.env      # SUPERMATRIX_SERVER_URL
sudo systemctl enable --now supermatrix-relay
```

Configuration is environment variables (`deploy/server.env.example` lists
them); secrets are files passed in with systemd's `LoadCredential`. Re-run
`install.sh` after `git pull` to upgrade.

### A relay without systemd or Go

A relay also runs where there's no systemd: a phone (Linux under proot, or
Termux), a container, WSL. `install.sh relay` notices and installs no unit,
only a `supermatrix-relay-start` script that runs the relay in the
foreground and starts it again if it stops; it runs while that terminal
stays open. Without Go it downloads the relay from the newest `relay-v*`
release (Linux amd64, arm64 or armv7, checked against its `SHA256SUMS`), so
it needs no checkout either:

```sh
curl -fsSL https://raw.githubusercontent.com/canavan-a/super-matrix/main/deploy/install.sh \
  | sudo bash -s relay smr_… --server https://matrix.example.com
supermatrix-relay-start
```

`--no-systemd` asks for this on a machine with systemd too, `--download`
downloads even with Go there, and `SUPERMATRIX_RELAY_VERSION=relay-v0.2.0`
picks a release. Nix services need systemd, so they stay off here. Pushing a
`relay-vX.Y.Z` tag builds and publishes those binaries
(`.github/workflows/relay-release.yml`); the release isn't marked latest, so
the app's updater still finds its `app-v*` releases.

### In a container / Kubernetes

The `Dockerfile` builds one image with the server, the relay, the admin CLI
and the web app. The server runs as a non-root user on 8080 (HTTP), 8443/tcp
(HTTPS) and 8443/udp (QUIC), with its state in `/data`:

```sh
docker build -t supermatrix .
docker run -d -v supermatrix:/data -p 80:8080 -p 443:8443/tcp -p 443:8443/udp \
  -e SUPERMATRIX_ADMIN_HOST=matrix.example.com \
  -e SUPERMATRIX_QUIC_PUBLIC=matrix.example.com:443 \
  -e SUPERMATRIX_ROOT_PASSWORD_FILE=/run/secrets/root-password \
  -v /etc/supermatrix/root-password:/run/secrets/root-password:ro supermatrix

# a relay, from the same image
docker run -d --entrypoint supermatrix-relay \
  -e SUPERMATRIX_SERVER_URL=https://matrix.example.com \
  -e SUPERMATRIX_RELAY_TOKEN_FILE=/run/secrets/relay-token \
  -v /etc/supermatrix/relay-token:/run/secrets/relay-token:ro supermatrix
```

`deploy/k8s/supermatrix.yaml` runs the server on k3s behind its bundled
Traefik: TLS passes through by SNI (so the server still gets its own
per-host certificates), port 80 goes through a plain Ingress, and QUIC uses a
UDP hostPort. Each domain added in the app also needs adding to its
`HostSNI` match and port-80 rules. Public bridges need their ports added
too (`SUPERMATRIX_PUBLIC_PORTS` in the env, and a hostPort or Service port for
each, TCP or UDP as the bridge is).

## Bridges

A **bridge** is a TCP or UDP port on one relay's machine that leads to a
service on another relay's network. In the app: **+ New → Bridge**.

```
postgres   tcp   laptop 127.0.0.1:5432  →  homelab 127.0.0.1:5432
syslog     udp   vps    127.0.0.1:514   →  homelab 10.0.0.2:514
```

The relay at the listening end opens the port itself; there's nothing else to
install. Each TCP connection gets its own stream, so connection pools work as
usual. UDP packets go through as they are, and each sender gets its own
socket at the far end so replies reach the right app. A sender that's quiet
for longer than the bridge's idle timeout (5 minutes by default) is forgotten,
and gets a new source port when it speaks again.

Neither relay reads the traffic. The service checks its own authentication
(Postgres' password, TURN's credentials), and sees the far relay as its
client. Several relays can reach the same service: give each its own bridge.

Bridged UDP rides a stream, so it arrives in order and isn't dropped: on a
lossy link, real-time traffic sees delay instead of loss. A bridge is one port
to one port. Protocols that open more ports mid-conversation (SIP media, FTP,
TFTP) or rely on broadcast (mDNS, DHCP) don't work through one; it's not a
VPN.

Relays say which bridges they support when they connect. One that's too old
is greyed out in the app until it's updated.

### Public bridges

A bridge can also listen on the server itself, open to the internet. Allow
some ports for them first:

```nix
services.supermatrix.publicBridges.ports = [ 3478 ];
services.supermatrix.publicBridges.portRanges = [ { from = 20000; to = 20100; } ];
```

Elsewhere, set `SUPERMATRIX_PUBLIC_PORTS=3478,20000-20100` and open those
ports in the firewall (the NixOS module does that with `openFirewall`). The
server's own ports are refused.

A public bridge can have a DNS name on one of your domains, like
`turn.example.com` on `*.example.com`; the app shows that as its address and
can check that it points at the server. It's only a name: raw TCP and UDP
carry no hostname, so the port decides which bridge a connection reaches, and
several bridges (or a deployment) can share a name on different ports. Raw TCP and UDP have no sign-in, so the
service's own authentication is the only lock. Each public bridge can have an
IP allow list, and one address can hold at most 32 connections (TCP) or 64
senders (UDP) on it.

**A range of ports on one public bridge.** Set **Ports** (`portCount`, or
`port_count` in a schema document) to carry a block: listen port 10000 with 19
ports serves 10000-10018 on the server, and port N leads to the target port
plus (N - 10000) on the relay's side, so 10000-10018 can lead to
127.0.0.1:20000-20018. It's for things that use a port per session, like call
audio (RTP) or a game server per match. Every port must be allowed in
`SUPERMATRIX_PUBLIC_PORTS`, and no two public bridges of the same protocol may
overlap. The relay gets one target per port, so any relay with bridges works;
its health shows as one entry for the bridge.

**TLS on a public TCP bridge.** A public TCP bridge with a DNS name can have
the server terminate TLS on its port (`tls: true`, or **Terminate TLS** in the
app). The server gets a Let's Encrypt certificate for the name, the same way
it does for deployments, and renews it; the target gets plain TCP. Clients
that speak TLS to a raw port (TURNS on 5349, for one) then need no
certificate on the target. The name has to point at the server, and TLS has
to be on there (`SUPERMATRIX_TLS=acme`). Whatever the client sends after the
handshake is passed on as is: there's still no sign-in.

**A TURN server behind a relay** works as a public bridge when every client
uses relay-only ICE (`iceTransportPolicy: "relay"`) with it. Only 3478 has to
be public, because media passes between the TURN server's own allocations on
its machine:

- Give coturn its own address as the relay address (`relay-ip=<its private
  IP>`, `allowed-peer-ip=<the same>`, no `external-ip`).
- Run it in its own container or network namespace: TURN users can send to
  that address, so nothing else should listen there.
- Bridge 3478/udp, and 3478/tcp for clients without UDP. Give the UDP bridge a
  long idle timeout (15 minutes or more), longer than clients' allocation
  refresh.

Peers that aren't relay-only, or that use another TURN server, can't reach it
this way. For them, run coturn on the server itself.

## SSH deployments

Pick **ssh** as a deployment's protocol and give the address the relay should
dial on its own machine, usually `127.0.0.1:22`. The deployment keeps its
hostname, certificate, sign-in and IP allow list; what changes is how it's
reached:

- **Terminal:** the `supermatrix` CLI carries ssh over a WebSocket on 443.
  When it has no session it prints a link and opens the deployment's sign-in
  in your browser, asks you to allow terminal access, and remembers the session
  (`~/.config/supermatrix`) until it would end in the browser too. ssh itself
  stays end to end; the sshd still wants its own key or password.

  ```
  # ~/.ssh/config
  Host ssh-box.example.com
    ProxyCommand supermatrix access %h
  ```

  `supermatrix login --no-browser HOST` is for machines without a browser:
  open the link anywhere and paste back what it shows. For scripts, set
  `SUPERMATRIX_TOKEN_FILE` to one of the deployment's API tokens.
- **Browser shell:** the deployment's own `https://` address is a terminal
  behind its sign-in. It asks for the server's username and password, and
  stores nothing. The host key is trusted the first time and checked after;
  the app can forget it.
- **A local port:** `supermatrix forward --listen 127.0.0.1:2222 HOST`, then
  `ssh -p 2222 user@127.0.0.1` or anything else that speaks to the port. Made
  to run as a service with an API token (below).

Either can be switched off per deployment in the app. Revoking access (a new
password, a removed address or token, a toggle, the allow list) also ends
connections already open, within 15 seconds. The session itself never passes
through the browser: the sign-in hands the CLI a single-use code that only
works with a secret the CLI kept (PKCE). Avoid **Public** for SSH: that puts
nothing but the sshd's own auth in front.

### Installing the client

- **NixOS:**

  ```nix
  imports = [ inputs.super-matrix.nixosModules.client ];
  programs.supermatrix = {
    enable = true;
    sshHosts = [ "ssh-box.example.com" ];  # ProxyCommand entries in the system ssh_config
    forwards.box = {                         # a service: supermatrix-forward-box
      host = "ssh-box.example.com";
      listen = "127.0.0.1:2222";
      tokenFile = "/run/secrets/ssh-box-token";
    };
  };
  ```
- **Any Linux with systemd:** `sudo deploy/install.sh client` installs
  `/usr/local/bin/supermatrix`; `sudo deploy/install.sh forward box
  ssh-box.example.com --listen 127.0.0.1:2222 smt_…` adds a
  `supermatrix-forward@box` service (`deploy/supermatrix-forward@.service`).
- **macOS, Windows, anything else:** `release/client.sh X.Y.Z` builds archives
  for Linux, macOS, Windows and FreeBSD (amd64/arm64), with
  `--publish` for a `client-vX.Y.Z` GitHub release. Or, with Go:
  `cd server && go build -o ~/bin/supermatrix ./cmd/supermatrix`.
- **Docker:** the image has it too:
  `docker run -i --rm --entrypoint supermatrix -e SUPERMATRIX_TOKEN=smt_… supermatrix access ssh-box.example.com`.
- **In dev:** the `supermatrix` command in `nix develop`, with
  `--url http://%h:8080` for `<name>.localhost` deployments.

## Managing deployments from a relay

Turn on **Manage its deployments** for a relay in the app, and the relay's
machine can create, change and delete that relay's deployments, and only
those, without the root password:

```sh
supermatrix-relay status                                  # is it allowed?
supermatrix-relay create grafana.example.com http://127.0.0.1:3000 --auth none
supermatrix-relay list
supermatrix-relay update grafana.example.com --auth login --password 'correct horse'
supermatrix-relay token create grafana.example.com ci --expires 30d
supermatrix-relay delete grafana.example.com
```

The running relay serves this as a plain HTTP API on `127.0.0.1:3388`, with
no auth, and passes it on to the server with its own token, so scripts and
tools on the machine can use it too (`curl 127.0.0.1:3388/deployments`). That
means anything that can run programs on the relay's machine can manage its
deployments, including their sign-in; leave it off for relays on machines you
share. `SUPERMATRIX_LOCAL_ADDR` (`localApi` in the NixOS module) moves it, or
`off` turns it off. The NixOS module puts `supermatrix-relay` on the PATH;
`install.sh relay` puts it in `/usr/local/bin`. Details:
[`docs/protocol.md`](docs/protocol.md#relays-managing-their-deployments).

## Configuration as code

Domains, IP and email groups, deployments and bridges can also be described
in one YAML document, kept in git and applied by CI: the server shows a plan
of what would change, then applies it all or nothing. What the document sets
is locked in the app (an override switch in Settings unlocks it for an
emergency), and markers hand chosen lists and fields back to the app.

```sh
supermatrix-admin schema export -server https://admin.example.com -token sma_… > supermatrix.yaml
supermatrix-admin schema plan  -f supermatrix.yaml   # exit 2 when something would change
supermatrix-admin schema apply -f supermatrix.yaml
```

Make the `sma_` token under Settings → API tokens; the app's Schema screen
(Settings → Open schema) plans and applies a pasted document too. The format,
the markers and a CI example: [`docs/schema.md`](docs/schema.md).

## The app

`app/` is the same React Native setup as super-chat: Android (sideloaded APK
with the in-app updater and themed launcher icons) and a web build from the
same code, which the server serves on the admin host. Sign in with the server
address and root password; manage relays and deployments; see which relays
are online and whether each target is reachable, live. See
[`app/README.md`](app/README.md) and [`release/README.md`](release/README.md).
