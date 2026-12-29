<p align="center">
    <img src="assets/headline.png" alt="Observer Agent" height="100%">
</p>

<p align="center">
  <a href="https://github.com/useobserver/agent/blob/main/LICENSE"><img src="https://img.shields.io/github/license/useobserver/agent?style=for-the-badge" alt="License"></a>
  <a href="https://github.com/useobserver/agent/releases"><img src="https://img.shields.io/github/release/useobserver/agent.svg?style=for-the-badge" alt="Latest Release"></a>
  <a href="https://docs.use.observer/agent/overview"><img src="https://img.shields.io/badge/Documentation-link-blue?style=for-the-badge" alt="Documentation link"></a>
</p>

<p align="center">
  <a href="https://status.use.observer"><img src="https://status.use.observer/badge.svg?style=for-the-badge" alt="Observer Cloud live status"></a>
</p>

# Observer Agent

The Observer Agent runs inside your network and checks what
[Observer](https://use.observer) cannot reach from outside: Prometheus, HTTP
and gRPC endpoints, databases, logs, CloudWatch, OTLP and more. It decides
each check's status on your host and sends the result to Observer Cloud over
one outbound HTTPS connection. Nothing connects in.

```
┌─────────────────┐   reads, each on   ┌──────────────┐   sends results,   ┌──────────────┐
│ Prometheus,     │   its own interval │ Observer     │   outbound HTTPS   │ Observer     │
│ HTTP, TCP, DNS, │ ◀───────────────── │ Agent        │ ─────────────────▶ │ Cloud        │
│ TLS, databases, │                    │ (this repo)  │                    │ status pages │
│ OTLP, logs, …   │                    │              │                    │              │
└─────────────────┘                    └──────────────┘                    └──────────────┘
```

**What leaves your network:** readings and verdicts (value, status, time and
a reason code), and a heartbeat about the agent itself: version and build,
uptime, host name and time, queue depth, active source types and the names of
custom probes.

**What stays on your host:** credentials, connection strings, raw query
responses and custom probe descriptions. Log forwarding (`BROADCAST_LOGS`)
is off by default. Browsing CloudWatch metrics from the console returns
metric names and dimensions, never values. More in
[Security and privacy](#security-and-privacy).

**Contents:** [Install](#install) · [Is it working?](#is-it-working) ·
[Upgrade](#upgrade) · [Check secrets](#check-secrets) ·
[Probe types](#probe-types) · [Requirements](#requirements) ·
[Configuration](#configuration) ·
[Security and privacy](#security-and-privacy) ·
[Restricted networks](#restricted-networks-proxy-and-egress-allowlist) ·
[Heartbeat relay](#heartbeat-relay) · [How it works](#how-it-works) ·
[Development](#development)

## Install

Create the agent in Observer first (Agents, Add agent). Its key
(`AGENT_KEY`, `obs_live_…`) is shown once. Add agent also builds the
install command for your platform with the key filled in.

### Linux and macOS

```bash
curl -fsSL https://use.observer/install.sh | AGENT_KEY=obs_live_... sh
```

The script downloads the agent binary for the machine, checks it against
`SHA256SUMS.txt` and installs it. On Linux with systemd it runs the agent as
the `observer-agent` service, with its settings in
`/etc/observer-agent/agent.env`. On macOS (13 or newer) it installs a LaunchAgent. The offline queue lives on
local disk. Running it again upgrades the binary and keeps the key unless you
give a new one.

The script is [`install.sh`](install.sh) at the repository root, the same
file `https://use.observer/install.sh` serves. Every release attaches it and
lists it in `SHA256SUMS.txt`; the cloud templates fetch it from the latest
release and fall back to `use.observer`.

### Docker

```bash
docker run -d --name observer-agent --restart unless-stopped \
  -v observer-agent-buffer:/data \
  -e AGENT_KEY=obs_live_... \
  ghcr.io/useobserver/agent:1
```

`docker logs observer-agent` says `Connected to Observer` once it has
reached Observer.

- **Keep the `/data` volume.** The image sets
  `BUFFER_PATH=/data/observer-agent-buffer.db`, so readings queued during a
  cloud outage (and the heartbeat relay queue next to it) survive the
  container being recreated, for example on upgrade. The same file holds the
  last list of checks: an agent that restarts while Observer cannot be
  reached goes on with them. Without a volume on `/data` both are lost with
  the container.
- **Tags.** `:1` is the latest 1.x release. Pin an exact version such as
  `:1.10.0` if you want upgrades to be explicit. `latest` moves only on
  release tags. Each release on the Releases page also ships standalone
  binaries with a `SHA256SUMS.txt` checksum file (named `SHA256SUMS` before
  1.6.0).
- **The agent's own page** listens on `127.0.0.1` inside the container, so
  `-p 10101:10101` alone does not reach it. Add
  `-e DEBUG_DASHBOARD_HOST=0.0.0.0 -e DEBUG_DASHBOARD_TOKEN=<a long random
  password> -p 127.0.0.1:10101:10101`, then open `http://localhost:10101`.
  See [Is it working?](#is-it-working)
- **No `ping`.** The image is distroless and ships no `ping` binary, so the
  `icmp` source reports `no_data` in it, and `--cap-add=NET_RAW` alone does
  not change that. For `icmp` checks, use the standalone binary on a host
  that has `ping`, or build a custom image that adds `iputils` (and grant
  `NET_RAW` to that container).

A [`docker-compose.yml`](./docker-compose.yml) is included for a
longer-lived deployment. It uses the `:1` tag.

### Kubernetes (Helm)

The [`observer-agent` chart](./charts/observer-agent) is published to
`oci://ghcr.io/useobserver/charts/observer-agent`. Put the agent key in a
Secret, then install the chart:

```bash
kubectl create namespace observability
kubectl create secret generic observer-agent -n observability \
  --from-literal=AGENT_KEY='obs_live_...'
helm install observer-agent oci://ghcr.io/useobserver/charts/observer-agent \
  -n observability --set existingSecret.name=observer-agent
```

The chart runs one replica (one agent key per release), keeps the local
queue on a 1Gi PersistentVolumeClaim at `/data`, runs as non-root with a
read-only root filesystem, and checks the agent with the image's own Bun
against `/healthz`. The [agent's own page](#is-it-working) stays inside the
pod; the chart's install notes show how to open it from your machine.

- **Check secrets:** put them in a Secret and pass it with `envFrom`. See
  [Check secrets](#check-secrets) for how to name them.
- **CloudWatch on EKS:** annotate the ServiceAccount with
  `eks.amazonaws.com/role-arn` (`serviceAccount.annotations`); the AWS SDK
  picks up the role.
- **Heartbeat relay and OTLP receiver:** `heartbeatRelay.enabled=true`,
  `otlp.enabled=true` (needs `otlp.tokenSecret.name`). Each adds a Service.
- **Private CA:** `caBundle.configMap`. **Proxy:** `proxy.https`,
  `proxy.noProxy`.

Every value is listed in the [chart README](./charts/observer-agent/README.md).

### In your cloud account

To check private services (databases, internal APIs, metrics) in AWS, Azure,
Google Cloud or Oracle Cloud, put the agent on a small VM in the same
network. Each template creates the VM in the network you choose, opens no
inbound port and installs the agent with the install script. Your cloud's
pricing applies.

| Cloud | Deploy | What it creates |
|---|---|---|
| AWS | `aws cloudformation deploy --stack-name observer-agent --template-file observer-agent.yaml --capabilities CAPABILITY_IAM --parameter-overrides AgentKey=obs_live_... VpcId=vpc-... SubnetId=subnet-...` with [`deploy/aws/observer-agent.yaml`](deploy/aws/observer-agent.yaml) | EC2 t4g.nano in your subnet, key in Secrets Manager |
| Azure | [![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fuseobserver%2Fagent%2Fmain%2Fdeploy%2Fazure%2Fazuredeploy.json) | Linux VM (Standard_B1s) in your subnet or a new network |
| Google Cloud | [![Open in Cloud Shell](https://gstatic.com/cloudssh/images/open-btn.svg)](https://shell.cloud.google.com/cloudshell/editor?cloudshell_git_repo=https%3A%2F%2Fgithub.com%2Fuseobserver%2Fagent&cloudshell_tutorial=deploy%2Fgcp%2Ftutorial.md&show=terminal) | e2-micro VM in your network, key in Secret Manager |
| Oracle Cloud | [Deploy to Oracle Cloud](https://cloud.oracle.com/resourcemanager/stacks/create?zipUrl=https%3A%2F%2Fraw.githubusercontent.com%2Fuseobserver%2Fagent%2Fmain%2Fdeploy%2Foci%2Fobserver-agent-oci-stack.zip) | VM in your subnet or a new network (Always Free shapes) |

The subnet needs outbound internet access: a public subnet with a public IP,
or a private subnet behind a NAT gateway.

On any other cloud that takes cloud-init user data (Vultr, Linode, Scaleway,
UpCloud, Exoscale, DigitalOcean Droplets and most others), paste this as the
user data when you create a Linux VM in the network of the services to check.
It installs the agent on the first boot. The console's Add agent, Cloud
platforms, gives you a copy with your key filled in. The key stays in the VM's
user data, which programs on the VM can read.

```yaml
#cloud-config
runcmd:
  - |
    { curl -fsSL --retry 5 https://github.com/useobserver/agent/releases/latest/download/install.sh -o /tmp/observer-install.sh ||
      curl -fsSL --retry 5 https://use.observer/install.sh -o /tmp/observer-install.sh; } &&
      AGENT_KEY="obs_live_..." sh /tmp/observer-install.sh
    rm -f /tmp/observer-install.sh
```

### On an app platform

Every option here runs the same image (`ghcr.io/useobserver/agent:1`) as a
small always-on service with no public port, on your own platform account.
Your platform's pricing applies. Paste the agent's key when the platform
asks for `AGENT_KEY`.

| Platform | Deploy | Offline queue |
|---|---|---|
| Render | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/useobserver/agent) | persistent disk |
| DigitalOcean | [![Deploy to DigitalOcean](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/useobserver/agent/tree/main) | lost on redeploy (App Platform has no volumes) |
| Railway | template coming soon | volume |
| Fly.io | in an empty directory: `fly launch --from https://github.com/useobserver/agent --copy-config --no-deploy`, then `fly secrets set AGENT_KEY=...` and `fly deploy` | volume |
| Coolify, Dokploy, Portainer | [`docker-compose.yml`](docker-compose.yml) as a Docker Compose service or stack | volume |

The templates: [`render.yaml`](render.yaml), [`fly.toml`](fly.toml) and
[`.do/deploy.template.yaml`](.do/deploy.template.yaml) at the repository
root (where the platforms look), the Railway template spec in
[`deploy/railway/`](deploy/railway/) and the Dokploy template in
[`deploy/dokploy/`](deploy/dokploy/).

### From source

```bash
bun install
export AGENT_KEY="obs_live_..."                         # from Add agent
export CLOUD_SERVER_URL="https://use.observer"
export PROMETHEUS_SERVER_URL="http://prometheus:9090"   # optional
bun run src/index.ts
```

A `.env` file works too. `PROMETHEUS_SERVER_URL` is needed only for
`prometheus` checks. Without it the agent logs a warning at boot,
`prometheus` checks report `no_data`, and every other source works
normally.

## Is it working?

The agent serves a page about itself on port 10101. On the machine it runs
on, open `http://127.0.0.1:10101`.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-dark.png">
    <img src="assets/screenshot.png" alt="The agent's own page: the way from the checks through the agent to Observer, and the list of checks with their last results" width="100%">
  </picture>
</p>

- **At the top**, whether the agent reaches Observer and since when. If
  something is wrong with the agent (a refused key, a proxy in the way, a
  wrong clock, a full disk), it says so in words and what to do about it.
- **Your checks**, by name: what each one looks at, its last value and
  status, its last 30 runs, and for a check without data the reason and what
  to try.
- **What happened**: the last lines of the log that matter.

To open it from another machine, set `DEBUG_DASHBOARD_HOST=0.0.0.0` and a
`DEBUG_DASHBOARD_TOKEN`. The browser asks for a password: that is the token,
with any user name. Scripts can send it as `Authorization: Bearer <token>`.
The page speaks plain HTTP, so keep the port inside your private network.
`ENABLE_DEBUG_DASHBOARD=false` turns the page off.

The same facts are at `/api/state` as JSON. `/healthz` answers `ok` without
a token while the agent runs, for a container or service check.

**No page at hand?** The log tells the same story: `docker logs`,
`kubectl logs` or `journalctl -u observer-agent`. It says when the agent is
connected, when the connection is lost and why, again every hour while it
lasts, when it is back, and which check has no data for which reason.
`observer-agent --version` prints the version and build, `--help` the
settings you need first.

## Upgrade

| Installed with | Upgrade |
|---|---|
| Install script | run the same command again; it keeps the key and the settings |
| Docker | `docker pull ghcr.io/useobserver/agent:1`, then remove the container and start it again with the same command |
| Docker Compose | `docker compose pull && docker compose up -d` |
| Helm | `helm upgrade` with the same values as at the install, for example `helm upgrade observer-agent oci://ghcr.io/useobserver/charts/observer-agent -n observability --set existingSecret.name=observer-agent` |

Results that wait to be sent, and the last list of checks, are in the file at
`BUFFER_PATH`. With that on a volume an upgrade loses nothing. What changed
in each version is in [`CHANGELOG.md`](CHANGELOG.md).

## Check secrets

A check never stores a secret. Its config names an environment variable on
the agent host, and the agent reads the value when the check runs. These
are the fields ending in `_ref` (such as `connection_string_ref`,
`token_ref`, `password_ref`, `api_key_ref` and the mTLS `client_cert_ref`,
`client_key_ref` and `ca_cert_ref`) and the values of `header_refs` and
`metadata_refs`. Only the name reaches Observer.

- **Name them with an `OBSERVER_` prefix**, such as `OBSERVER_PG_DSN`. The
  agent reads any `OBSERVER_` name that is not one of its own settings, so a
  check can never read the host's other variables.
- **Unprefixed names are deprecated.** They still work, and the agent logs a
  warning the first time each one supplies a value. They stop resolving by
  default no earlier than agent 1.11.0 and not before 2027-04-01. Rename the
  variable on the host and in the check.
- **Choose the rule yourself.** `OBSERVER_PROBE_REFS_PREFIX_ONLY=true`
  applies the prefix-only default now. `OBSERVER_PROBE_SECRET_REFS` lists
  exactly the names checks may read instead (comma-separated, a trailing `*`
  matches a prefix, for example `DB_DSN,PROBE_*`).
- **The agent's own credentials are never readable** by a check: `AGENT_KEY`,
  the Prometheus password, token and headers, and the dashboard and OTLP
  tokens. From 1.9.0 the settings the agent owns that can carry credentials
  (`PROMETHEUS_SERVER_URL`, `PROMETHEUS_TENANT_ID`, `HTTP_PROXY`,
  `HTTPS_PROXY`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`,
  `AWS_SESSION_TOKEN`) read as unset too, unless you list them in
  `OBSERVER_PROBE_SECRET_REFS`.
- **Certificates and keys** for mTLS can be the PEM itself or a path to a PEM
  file, such as a mounted Kubernetes Secret. A file is read only if it is a
  regular file of at most 1 MB.
- **Restart after adding one.** The agent reads the environment it started
  with. A check whose variable is missing reports `no_data` with a reason
  such as `db_dsn_missing`, and the console names the variable and the
  agent.

Several checks can read different databases from one agent: give each its
own variable (`OBSERVER_PG_ORDERS_DSN`, `OBSERVER_PG_BILLING_DSN`). Two
checks that name the same variable read the same database.

## Probe types

Each metric definition carries a `source_type`. The agent dispatches by
type and reports the sample value below.

| Type            | Status     | Sample value                                         |
| --------------- | ---------- | ---------------------------------------------------- |
| `prometheus`    | shipped    | PromQL scalar                                        |
| `http`          | shipped    | response_time_ms                                     |
| `tcp`           | shipped    | connect_time_ms                                      |
| `dns`           | shipped    | resolve_time_ms                                      |
| `tls_cert`      | shipped    | days_until_expiry                                    |
| `domain_expiry` | shipped    | days until the domain name runs out                  |
| `icmp`          | shipped    | latency ms / packet loss % / reachability            |
| `grpc`          | shipped    | health state / Check latency ms                      |
| `websocket`     | shipped    | handshake ms / round-trip ms / connection            |
| `database`      | shipped    | numeric scalar from a read-only query                |
| `otlp`          | shipped    | aggregated OTLP data-point value                     |
| `cloudwatch`    | shipped    | latest metric value                                  |
| `loki`          | shipped    | numeric scalar from a LogQL aggregation              |
| `elasticsearch` | shipped    | numeric scalar from an aggregation                   |
| `custom`        | shipped    | numeric scalar from a registered probe function      |
| `host`          | shipped    | CPU / memory / filesystem / network / load-average % |
| `mtls_http`     | deprecated | delegates to `http`                                  |

- `icmp` runs the system `ping` and needs the `CAP_NET_RAW` capability (or
  equivalent) on the host. It works with the standalone binary or a custom
  image that adds `iputils`; the published image has no `ping` (see
  [Docker](#docker)).
- `mtls_http` is kept for backward compatibility; configure mutual TLS on the
  `http` source instead.
- `http` checks refuse cloud metadata service addresses (from 1.9.0). See
  [Security and privacy](#security-and-privacy).

## Requirements

- **Nothing to install first** for the image and the binaries: everything is
  inside. To run it from source you need [Bun](https://bun.sh) 1.4.5, the
  version the image and the binaries are built on.
- **Linux** is first-class for the `host` source (it reads `/proc`). macOS is
  supported with coarser values: memory is Activity Monitor's "Memory Used"
  (wired + active + compressed pages over physical memory, from `vm_stat` and
  `sysctl`), not free pages alone, and network reports `no_data`
  (`host_metric_unsupported_platform`). On other platforms `host` checks
  report `no_data`.
- **`ping` plus `CAP_NET_RAW`** on the host, for the `icmp` source only (not
  available in the published distroless image).

## Configuration

Every setting is an environment variable. Only `AGENT_KEY` is required.

**Connection**

| Variable                | Default                | Purpose |
| ----------------------- | ---------------------- | ------- |
| `AGENT_KEY`             | (required)             | The agent's credential (`obs_live_…`), from Add agent |
| `CLOUD_SERVER_URL`      | `https://use.observer` | Observer Cloud receiver |
| `SKIP_SSL_VERIFICATION` | `false`                | TLS certificate verification on the cloud channel is on by default. Set `true` only to trust self-signed certificates in development |

**Prometheus**

| Variable                        | Default  | Purpose |
| ------------------------------- | -------- | ------- |
| `PROMETHEUS_SERVER_URL`         | (unset)  | Prometheus endpoint for `prometheus` checks. When unset, those checks report `no_data`; other sources are unaffected |
| `PROMETHEUS_BASIC_AUTH_ENABLED` | `true`   | HTTP basic auth on Prometheus |
| `PROMETHEUS_USERNAME`           | `admin`  | Basic-auth username, used when basic auth is on |
| `PROMETHEUS_PASSWORD`           | (unset)  | Basic-auth password, used when basic auth is on |
| `PROMETHEUS_BEARER_TOKEN`       | (unset)  | `Authorization: Bearer` token for Prometheus-compatible APIs. Mutually exclusive with basic auth (1.6.2+) |
| `PROMETHEUS_TENANT_ID`          | (unset)  | Sent as `X-Scope-OrgID` for Grafana Mimir / Cortex multi-tenancy (1.6.2+) |
| `PROMETHEUS_HEADERS`            | (unset)  | Extra request headers: a JSON object or `Name: value; Name2: value`. Values are never logged (1.6.2+) |

**Checks**

| Variable                                | Default | Purpose |
| --------------------------------------- | ------- | ------- |
| `OBSERVER_PROBE_SECRET_REFS`            | (unset) | The only env var names checks may read, comma-separated, a trailing `*` matches a prefix. See [Check secrets](#check-secrets) (1.8.0+) |
| `OBSERVER_PROBE_REFS_PREFIX_ONLY`       | `false` | `true`: with no `OBSERVER_PROBE_SECRET_REFS`, checks read only `OBSERVER_` names (1.9.0+) |
| `OBSERVER_PROBE_ALLOW_METADATA_TARGETS` | `false` | `http` checks refuse cloud metadata service addresses (169.254.169.254 and similar); `true` lets one be checked on purpose (1.9.0+) |

**Offline queue and logs**

| Variable              | Default                      | Purpose |
| --------------------- | ---------------------------- | ------- |
| `BUFFER_PATH`         | `./observer-agent-buffer.db` | Local SQLite file for unsent results and the last list of checks. The container image sets `/data/observer-agent-buffer.db`; mount a volume on `/data` |
| `BUFFER_MAX_ROWS`     | `200000`                     | Max unsent results before the oldest are dropped. The default takes about 60 MB and lasts more than two days for 50 checks that report every minute |
| `VERBOSE`             | `false`                      | DEBUG-level local logs |
| `BROADCAST_LOGS`      | `false`                      | Forward agent logs to the cloud for the operator dashboard |
| `LOG_BROADCAST_LEVEL` | `WARN`                       | Minimum level to forward |

**The agent's own page and heartbeat relay**

| Variable                  | Default     | Purpose |
| ------------------------- | ----------- | ------- |
| `ENABLE_DEBUG_DASHBOARD`  | `true`      | Serve the [agent's own page](#is-it-working) |
| `DEBUG_DASHBOARD_HOST`    | `127.0.0.1` | Address the page listens on. Anything but loopback requires `DEBUG_DASHBOARD_TOKEN` |
| `DEBUG_DASHBOARD_PORT`    | `10101`     | Port of the page |
| `DEBUG_DASHBOARD_TOKEN`   | (unset)     | Password for the page (or bearer token for scripts). Required before it listens on anything but loopback |
| `HEARTBEAT_RELAY_ENABLED` | `false`     | `true` starts the [heartbeat relay](#heartbeat-relay) for jobs without internet access |
| `HEARTBEAT_RELAY_HOST`    | `127.0.0.1` | Relay bind address. Set `0.0.0.0` to accept pings from other hosts or pods |
| `HEARTBEAT_RELAY_PORT`    | `10102`     | Relay port |

**OTLP receiver**

| Variable                          | Default          | Purpose |
| --------------------------------- | ---------------- | ------- |
| `OBSERVER_OTLP_DISABLE`           | `false`          | `true` turns off the built-in OpenTelemetry Protocol receiver |
| `OBSERVER_OTLP_LISTEN_ADDR`       | `127.0.0.1:4318` | OTLP/HTTP bind address. A non-loopback address requires `OBSERVER_OTLP_BEARER_TOKEN` |
| `OBSERVER_OTLP_BEARER_TOKEN`      | (unset)          | Bearer token required when the receiver binds a non-loopback address |
| `OBSERVER_OTLP_MAX_BODY_BYTES`    | `16777216`       | Max request body size (16 MiB; 1 MiB floor) |
| `OBSERVER_OTLP_MAX_BUFFER_POINTS` | `1000`           | Max distinct streams buffered before the oldest is dropped |

**Network** (read by the Bun runtime; see [Restricted networks](#restricted-networks-proxy-and-egress-allowlist))

| Variable              | Default | Purpose |
| --------------------- | ------- | ------- |
| `HTTPS_PROXY`         | (unset) | Proxy for outbound HTTPS, such as the cloud channel |
| `HTTP_PROXY`          | (unset) | Proxy for outbound plain HTTP |
| `NO_PROXY`            | (unset) | Comma-separated hosts, suffixes, IPs and CIDR ranges that bypass the proxy |
| `NODE_EXTRA_CA_CERTS` | (unset) | Path to an extra CA bundle to trust, such as a TLS-inspecting proxy's CA |

## Security and privacy

- **Readings, verdicts and agent telemetry.** Each push carries
  `{ metric_id, value, status, timestamp }` plus an optional reason code.
  Every 30 seconds the agent sends a heartbeat about itself: version and
  build, uptime, host name (`os.hostname()`), the host's time (from 1.10.0),
  queue depth and age, active source types, and the names of custom probes
  (from 1.7.0 a probe's description stays on the host). Credentials,
  connection strings and raw query responses stay on your host; query
  strings are sha256-prefixed in any logs.
- **Secrets stay local.** Connection strings, AWS credentials, client keys
  and auth headers are read from named env vars on the host and never sent
  to the cloud. A check can read only the names described in
  [Check secrets](#check-secrets), never the agent's own credentials.
- **No cloud metadata by accident.** `http` checks refuse cloud metadata
  service addresses (169.254.169.254, the ECS and Azure equivalents,
  `metadata.google.internal`, names that resolve to them and their IPv6
  spellings), including through redirects, and report `target_not_allowed`.
  Set `OBSERVER_PROBE_ALLOW_METADATA_TARGETS=true` to check one on purpose.
- **CloudWatch browsing returns names only.** When you browse CloudWatch
  metrics in the console, the agent runs `ListMetrics` with the host's AWS
  credentials and returns metric names and dimensions, no values.
- **Log forwarding is opt-in.** `BROADCAST_LOGS` is `false` by default; when
  on, only entries at or above `LOG_BROADCAST_LEVEL` are sent.
- **TLS on by default.** Certificate verification on the cloud channel is on
  unless you set `SKIP_SSL_VERIFICATION=true`.
- **Loopback by default.** The agent's own page and the OTLP receiver bind to
  `127.0.0.1`, and each refuses a non-loopback address until you set its
  bearer token (`DEBUG_DASHBOARD_TOKEN` / `OBSERVER_OTLP_BEARER_TOKEN`). The
  heartbeat relay is off unless `HEARTBEAT_RELAY_ENABLED=true`, binds
  `127.0.0.1` by default, and forwards only what a job sends it: the ping,
  its exit code and up to 10 KB of request body.

## Restricted networks (proxy and egress allowlist)

The agent works with the Bun runtime's proxy, `NO_PROXY` and CA-bundle
variables. The behavior below was verified by running the agent, including
the compiled binary, behind a local proxy.

### Egress requirements

The agent needs outbound HTTPS (port 443) to exactly **one** host: the one
in `CLOUD_SERVER_URL`. Everything else it talks to (probe targets:
Prometheus, HTTP endpoints, databases, …) is on your own network. There is
no inbound requirement and no second outbound destination.

On an allowlist, permit `443/tcp` to the cloud host. A network with no
egress at all cannot reach Observer Cloud; the agent needs at least a proxy
path to the cloud host.

### Proxy configuration

Set `HTTPS_PROXY` (and `HTTP_PROXY` for any plain-HTTP probe traffic). Both
the upper- and lower-case names are honored.

```bash
export HTTPS_PROXY="http://proxy.corp:3128"
# authenticated proxy:
export HTTPS_PROXY="http://user:pass@proxy.corp:3128"
```

With this set, the agent's heartbeat and verdict pushes travel through the
proxy (verified: they appear as `CONNECT` entries in the proxy's access
log).

### NO_PROXY for internal probe targets

`HTTPS_PROXY` and `HTTP_PROXY` apply to the whole process. Without
`NO_PROXY`, the agent's HTTP-based probes to your **internal** systems would
also go through the corporate proxy. That is usually wrong, and can expose
data. List your internal targets in `NO_PROXY` so they are reached
directly:

```bash
export NO_PROXY="prometheus.internal,.corp.local,10.20.30.40"
```

How `NO_PROXY` matches:

| Form                        | Example               | Matches                         |
| --------------------------- | --------------------- | ------------------------------- |
| Exact host                  | `prometheus.internal` | that host                       |
| Domain suffix (leading dot) | `.corp.local`         | `corp.local` and `*.corp.local` |
| Bare suffix                 | `corp.local`          | `corp.local` and `*.corp.local` |
| Exact IP                    | `10.20.30.40`         | that address                    |
| CIDR range                  | `10.0.0.0/8`          | any address in the range        |
| Match-all                   | `*`                   | every host (disables the proxy) |

**Not supported** (verified not to match): mid-string globs (`host.*`). A
suffix matches only at a dot: `corp.local` does not match `xcorp.local`.
Agents before 1.8.3 (Bun 1.3.6) did not match CIDR ranges, and matched a
bare suffix anywhere in the name.

Which sources use the proxy:

- `http`, `prometheus`, `loki` and `elasticsearch` use the runtime's HTTP
  client, so they honor the proxy and `NO_PROXY`.
- `websocket` issues a `CONNECT` through `HTTPS_PROXY`.
- `tcp`, `dns` and `icmp` do not use HTTP and always connect directly.
- `cloudwatch` and `grpc` are **not supported through an HTTP proxy**: the
  AWS SDK and the gRPC client do not read these variables, so their traffic
  does not go through the proxy.

### TLS-inspecting proxies (custom CA)

If the proxy terminates and re-signs TLS, point the runtime at the corporate
CA bundle so the re-signed certificate verifies:

```bash
export NODE_EXTRA_CA_CERTS="/etc/observer/corp-ca.pem"
```

Verified: with the CA bundle present, the cloud channel verifies and
connects normally; without it, the connection fails with
`unable to verify the first certificate`. **Do not** use
`SKIP_SSL_VERIFICATION=true` for this. It turns certificate verification off
entirely and exposes the `AGENT_KEY` to interception; it exists for local
development only.

### Hosts without registry access

- **Internal registry mirror:** pull `ghcr.io/useobserver/agent:<version>`
  through your mirror, or move it with `docker save` / `docker load`.
- **Standalone binary:** the compiled binary (`bun run build:binaries`) has
  no runtime dependency to fetch, so it runs on hosts that cannot reach a
  package registry. It honors the proxy and CA variables above in the same
  way. `observer-agent --version` prints its version and build, without a key.

## Heartbeat relay

Heartbeat checks expect your job to call a ping URL on Observer Cloud. A job
in a private network with no internet access can ping the agent instead,
and the agent forwards the ping over its own outbound connection.

Turn it on for the agent:

```bash
HEARTBEAT_RELAY_ENABLED=true
HEARTBEAT_RELAY_HOST=0.0.0.0   # only when other hosts or pods send pings
HEARTBEAT_RELAY_PORT=10102
```

Then point the job at the agent. The paths are the same as on the ping URL,
with the agent's address in front:

```bash
curl -fsS -m 10 --retry 3 -o /dev/null http://<agent-host>:10102/heartbeat/<token>/start
/usr/local/bin/backup.sh \
  && curl -fsS -m 10 --retry 3 -o /dev/null http://<agent-host>:10102/heartbeat/<token> \
  || curl -fsS -m 10 --retry 3 -o /dev/null http://<agent-host>:10102/heartbeat/<token>/fail
```

- `/heartbeat/<token>` reports success, `/start` a run start, `/fail` a
  failure, and `/<exit code>` (or `?exit=<n>`) a finish with that exit code.
  `GET`, `POST` and `HEAD` all work. A `POST` body (the first 10 KB) is kept
  as the run's output.
- The agent answers `202` as soon as the ping is queued. It cannot tell
  whether a token is valid, so a well-formed ping always gets `202`; an
  unknown token, or one for a check in another organization, is dropped by
  Observer and logged by the agent as `not_found`.
- Pings wait in a durable local queue (`<BUFFER_PATH>` with a `-relay`
  suffix, up to 5000 pings) and are delivered in order, so a short cloud
  outage loses nothing. Each ping keeps the time the agent received it, so a
  delayed delivery does not make the check look late. Pings delayed by more
  than an hour are recorded as one hour old.
- If the agent stops, relayed checks go late like any missed run, and the
  agent's own offline alert fires.
- Limits: 60 pings a minute per token and 600 a minute in total. Tokens never
  appear in full in the agent's logs.

**Exposure.** The relay listens on `127.0.0.1` unless you set
`HEARTBEAT_RELAY_HOST`. It has no bearer token: a ping token is the only
credential, the same as on the ping URL, and the relay returns nothing but
`202`. Keep a non-loopback relay inside your private network (for example a
cluster-internal Kubernetes Service), and do not publish the port to the
internet.

## How it works

- **Definitions.** The agent sends a heartbeat every 30 seconds. The
  response carries a version of the agent's metric definitions; when it
  changes, the agent fetches its definitions again right away, so console
  edits apply within about 30 seconds. It also polls every 30 seconds for
  the first 10 minutes after start while it has no definitions, and every
  5 minutes as a backstop (the only trigger against clouds that do not send
  a version).
- **Checks.** Each definition runs on its own interval. A new or changed one
  runs within 8 seconds; after that, checks are spread over the interval
  instead of all running at the same moment. A verdict is pushed when the
  status changes or when its forced-push interval comes around.
- **Offline queue.** Every result goes into a local SQLite file first and is
  sent from there, so an outage of Observer or of your connection loses
  nothing while the queue has room. The agent tries again with growing
  waits, and sends what has piled up within seconds once the connection is
  back. If the file can't be written (a full or read-only disk), it goes on
  in memory and says so on its page.

### Status evaluation

Operators are strict everywhere: `over` is `>`, `under` is `<`, `equal` is
`=`. A value exactly equal to a threshold under `over` or `under` does NOT
match. Observer Cloud applies the same rule.

For each metric:

- if the value matches `healthy_*`, the status is `healthy`;
- else if it matches `unhealthy_*`, it is `unhealthy`;
- else it is `degraded`.

The agent sends the raw verdict on every read; the cloud owns any dwell
gating before a public status changes.

### Managed-prober mode

`src/prober/main.ts` is a separate entry point that Observer uses to run
hosted outside-in checks from its own locations. You do not need it to
monitor your own systems. It takes a prober credential
(`OBSERVER_PROBER_KEY`, `obs_prb_…`), never an agent key, runs only `http`,
`tcp`, `dns`, `tls_cert` and `icmp` checks, and refuses any target that is
not a public address: every name is resolved through public resolvers,
every answer is checked, the connection is pinned to the checked address,
and every redirect is checked again. `PROBER_DENY_CIDRS` adds public
addresses or ranges a prober must never reach.

## Development

### Building from source

Bun runs `.ts` directly; there is no transpile step.

```bash
bun install
bun --bun tsc --noEmit -p tsconfig.json   # typecheck (strict)
bun test                                   # run all tests
bun run build:binaries                     # standalone binaries (all targets)
```

Tests cover status computation, buffer durability, drain backoff, queue lag
classification, every shipped source's `validateConfig` and `execute` happy
paths, the source lifecycle adapter, and the evaluator's no-data and
strict-operator branches.

### Source abstraction

Every source implements the same `Source` lifecycle contract defined in
`@observer/protocol`:

```ts
export interface Source<TConfig = Record<string, unknown>> {
  readonly mode: "pull" | "push";
  validateConfig(config: unknown): null | string;
  init(
    config: TConfig,
    env?: unknown,
  ): Promise<SourceInstance> | SourceInstance;
}

export interface SourceInstance {
  read(): Promise<ProbeResult>;
  dispose(): Promise<void> | void;
}
```

`ProbeResult` carries the numeric value, an ISO timestamp, an optional
`status_hint: "no_data"`, and reason and metadata fields. The scheduler
hands the result to `evaluate()` in `src/evaluator.ts`, which applies the
strict-operator rules above and produces the final status.

- **Pull sources** fetch a fresh value on demand: `init()` once per
  definition, `read()` on the polling interval, `dispose()` when the
  definition disappears. Older modules export the stateless `ProbeSource`
  shape (`validateConfig` + `execute`), which the `asPullSource` adapter
  lifts into `Source` form.
- **Push sources** receive data instead of fetching it: `init()` opens a
  receiver and buffers incoming samples, `read()` returns the latest
  buffered sample (or `no_data` when empty), and `dispose()` shuts the
  receiver down.

### Adding a new source type

1. Add the identifier to `SourceType` in
   `packages/protocol/src/definition.ts`.
2. Add a Zod schema for the config in `packages/probe-config/src/`.
3. **Pull source:** create `src/sources/<name>.ts` exporting
   `validateConfig` and `execute`, and add it to `SOURCES` in
   `src/sources/index.ts`; the adapter wraps it automatically.
4. **Push source:** create `src/sources/<name>.ts` exporting a
   `Source<TConfig>` object with `mode: "push"`, and add it to the
   `PUSH_SOURCES` map in `src/sources/index.ts`.
5. Write tests in `tests/<name>.test.ts`.

### Repository layout

```
.
├── src/
│   ├── index.ts          # Entry: heartbeat, drain loop, probe jobs
│   ├── schedule.ts       # When each check runs, spread over its interval
│   ├── sources/          # Probe runtimes + dispatch registry
│   ├── prober/           # Managed-prober mode (Observer-operated outside-in checks)
│   ├── evaluator.ts      # Pure threshold evaluation
│   ├── status.ts         # Strict-operator comparison helpers
│   ├── buffer.ts         # Durable on-disk queue (bun:sqlite)
│   ├── drain.ts          # Drain controller with exponential backoff
│   ├── cloud-link.ts     # The connection to Observer, and what is wrong with it
│   └── dashboard*.ts     # The agent's own page (:10101)
├── packages/
│   ├── protocol/         # Cloud↔agent wire contract
│   ├── probe-config/     # Zod schemas and the words for reason codes
│   └── retry/            # How long a call may take, and when it is tried again
├── charts/               # Helm chart
├── deploy/               # Templates for clouds and app platforms
├── tests/                # Bun tests
├── scripts/              # Binary build driver (bun --compile)
├── install.sh            # The install script
├── Dockerfile
├── docker-compose.yml
├── LICENSE               # Apache-2.0
└── README.md             # this file
```

## Versioning

Releases follow semver. Breaking changes to the heartbeat or push contracts
are major bumps. Check `packages/protocol` for the wire contract version a
given build targets. Release notes are in [`CHANGELOG.md`](CHANGELOG.md).

## License

Apache License 2.0. See [`LICENSE`](./LICENSE).
