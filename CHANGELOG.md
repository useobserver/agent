# Changelog

All notable changes to the Observer Agent. Versions follow [semver](https://semver.org).
The image tags `1`, `1.x` and `latest` track the newest 1.x release.

## Unreleased

### Clearer answers about the key

- When `AGENT_KEY` holds an API key instead of an agent's key, the agent's page and its log say so and name the key to use. Before, they only said that the key was not accepted.
- When `AGENT_KEY` is missing, the message says where to find it.

## 1.11.0 (2026-12-30)

This release lets the agent watch when your domain names run out. There is nothing to change when you upgrade. The new check appears under **Add a metric** with the next update of the console, and agents on this version are ready for it.

### Domain names that run out

- The agent asks a domain's registry twice a day and reports how many days are left, so a forgotten renewal shows up while there is still time.
- You can give it the address of a service, such as `status.example.com`. It finds the domain behind it.
- When a registry cannot be reached, the last date it gave counts for up to a week.
- Some country endings, `.de` among them, do not publish the date. The check says so.
- Behind a firewall, let the agent reach `data.iana.org` and the registries over HTTPS, and TCP port 43 for the country endings that only answer there.

### The agent's own page on a phone

- An opened check no longer squeezes the list. Before, it also showed the word "false" where it had nothing to say.

## 1.10.0 (2026-12-28)

This release is about trust: you can see at a glance whether the agent works, and it loses fewer results when the network or the machine lets it down. There is nothing to change when you upgrade. Settings, ports and image tags stay the same.

### A new page on port 10101

The agent's own page was a list of counters. It now answers the questions you open it with.

- **Is it working?** The top of the page shows the way from your checks through the agent to Observer, and which part is broken. A refused key, a login page or proxy in the way, a wrong clock or a full disk is named in plain words, with what to do about it.
- **What are my checks doing?** Every check is listed by its name, with what it looks at, its last value and status and its last 30 runs. A check without data says why, and what to try.
- **What happened?** The last lines of the log that matter.

You can now open the page from another machine in a browser: set `DEBUG_DASHBOARD_HOST` and `DEBUG_DASHBOARD_TOKEN` as before, and type the token as the password. If you read `/api/state` from a script, everything you use is still there.

### Fewer lost results

- After an outage, waiting results are sent within seconds of the connection coming back. Before, it could take up to five minutes.
- A long outage no longer costs results. Before, the oldest one was dropped every hour or two.
- An agent that restarts while Observer cannot be reached goes on with the checks from its last run. Before, it measured nothing until the connection was back. The list is kept in the file with the unsent results (`BUFFER_PATH`), so keep that file on a volume.
- A login page or proxy that answers "OK" in Observer's place is no longer taken for Observer. Before, results it swallowed were gone.
- A full or read-only disk no longer stops the agent. It keeps unsent results in memory, says so, and goes back to the file when it can.
- An unexpected error inside one check no longer stops all the others.
- A second agent started on the same machine by mistake is told that the port is taken. Before, both answered on it in turns.

### A log you can read

- The log says when the agent is connected, when the connection is lost and why, and when it is back. An outage is a few lines, not one line per try, and a long one is said again every hour with how many results wait.
- Checks appear by their names. A line is written when a status changes, instead of one for every reading, and a check without data says why. `VERBOSE=true` brings the line for every reading back.
- When the host's clock is more than 90 seconds off, the log says so, and Observer shows it on the agent's page in the console. Before, readings were refused or shown as delayed and nothing said why.
- `observer-agent --help` prints how to start the agent. Before, it answered that `AGENT_KEY` is missing.

## 1.9.1 (2026-12-26)

- Checks that share an interval no longer all run at the same moment. After its first run, each check and each regular push gets its own place in the interval and keeps it, so your services and the push queue see a steady flow instead of a spike every round. No check runs less often than before.
- `observer-agent --version` (or `-v`) prints the version and build, without a key. Before, it started the agent.
- The standalone binaries report themselves to Observer as official builds. Before, the console showed "Source build" for every binary installed on Linux, macOS or Windows.
- CloudWatch and OTLP checks date a result by the moment they read it. Before, they used the data point's own time, so a check on a slow metric (a 15-minute or one-hour CloudWatch period) could show as delayed or without data while it ran well.
- Prometheus and Loki checks date a result by the agent's clock. Before, a server whose clock was a few minutes off could have its values refused, or a recovery ignored.
- When you change a check while it is running, the result of the old version is dropped. Before, it could arrive after the first result of the new one and stay on the page until the next change.
- A check that never gets an answer reports `ETIMEDOUT` after 90 seconds at the latest. Before, a database session that stopped answering between two statements left its check silent.
- MySQL checks work on MariaDB. Before, every one failed with a database error, because MariaDB names the query time limit differently.
- CloudWatch checks on a `Sum` or a `SampleCount` read the last period that has ended. Before, they read the period still running, which counts only part of it and could turn a healthy check unhealthy.
- The CPU figure of a host that runs virtual machines no longer counts their time twice.
- OTLP checks wait for the first data after the agent starts, up to two minutes. Before, every restart of the agent reported no data on them, and a cumulative histogram showed its lifetime count for a moment.
- An OTLP point that a service sends twice no longer reads as zero.
- HTTP checks look for the text an answer has to contain in its first 1 MB. Before it was the first 4 KB, or a little more when the network sent larger pieces, so a text further down the page could be found one minute and missed the next.
- DNS checks compare an expected IP address as a whole. Before, an expected `203.0.113.1` also accepted `203.0.113.10`.
- HTTP checks follow redirects to `http` and `https` addresses only, and report `redirect_scheme_not_allowed` for anything else. Before, a redirect to a `file:` address made the agent read a file on its own host.
- MySQL checks refuse MariaDB's executable comments (`/*M! ... */`), as they already refuse MySQL's.
- Postgres and MySQL checks read two rows at most, which is enough to say that a query returns more than one. Before, a query without a `LIMIT` on a big table loaded all of it into the agent's memory.
- A Redis check opens a new connection after one that stopped answering. Before, it could report a timeout for many minutes after a failover, with Redis up again. Postgres and MySQL checks no longer hold on to such a connection either.
- Postgres checks say that the connection failed when the server closes it or does not answer the connect. Before, they reported a general database error.
- When the file that holds unsent results is damaged (a power cut, a failing disk), the agent moves it aside and starts a new one. Before, some damage left the agent silent until someone deleted the file, restarts included.
- A 404 on the way to Observer, such as from a proxy that has no route for a moment, no longer empties the queue of unsent results.
- A console test or CloudWatch metric search that never finishes is given up after a minute. Before, it stopped every later one until the agent was restarted.
- The CloudWatch metric search says when the list is cut at 500 metrics.
- Ping checks read the latency on Alpine Linux. Before, they reported that no reply came. A name that cannot be resolved is reported as such on more systems.
- WebSocket checks no longer leave a connection open on every run against a server that accepts it and never answers.
- OTLP checks stored without an age limit use the documented two minutes. Before, their last value never went stale.
- The network rate of a host is right on a busy machine, where the half-second measurement takes longer.
- Updated the MySQL client (security release of `mysql2`).

## 1.9.0 (2026-12-13)

- Managed probers accept only plain JSON paths (no filter or script expressions) and stop an evaluation that runs too long, reporting `json_path_too_complex`.
- Managed probers accept `PROBER_DENY_CIDRS`, a comma-separated list of IP addresses or CIDR ranges that checks may never reach, even when they are public. It applies to DNS check resolvers too.
- Database checks refuse a few more ways of reaching blocked SQL functions (Postgres Unicode-escape names, the `query_to_xml` family, MySQL hints that lift the execution limit), and Postgres checks set their statement timeout inside the transaction.
- HTTP checks refuse cloud metadata service addresses (169.254.169.254, the ECS and Azure equivalents, `metadata.google.internal`, names that resolve to them, and their IPv6 spellings), including through redirects, and report `target_not_allowed`. Set `OBSERVER_PROBE_ALLOW_METADATA_TARGETS=true` on the agent to check one on purpose.
- Redis checks wait for the connection before the first command, so the first sample after a start (and the console Test button) no longer reports a database error against a healthy Redis.
- Prometheus checks send your `PROMETHEUS_*` credentials only to your own Prometheus URL (same origin and path prefix). They follow redirects on your own origin, and refuse a redirect to another origin.
- Prometheus, Loki and Elasticsearch checks read at most 10 MB of a response (`json_body_too_large` beyond that), and a secret ref that points at a file reads only a regular file up to 1 MB.
- Checks stored without optional settings (such as a database statement timeout or a CloudWatch period) now run with the documented defaults instead of reporting a misleading error.
- The OTLP receiver ignores data points dated more than a few minutes ahead of the agent's clock (it stamps them with the current time), truncates very large attributes, answers malformed payloads with 400, and without a bearer token refuses browser cross-origin requests.
- Deploy templates for AWS (CloudFormation), Azure, Google Cloud (Cloud Shell) and Oracle Cloud (Resource Manager) put the agent on a small VM inside your own cloud network, so it can check private services there. Each opens no inbound port and installs the agent with the install script.
- The install script is now `install.sh` in this repository, and every release attaches it and lists it in `SHA256SUMS.txt`. The cloud templates and the cloud-init user data fetch it from the latest release, falling back to `use.observer`.
- On macOS, running the install script again with a new key keeps the other variables the launchd service sets, such as your check secrets. Before, it kept only the key and the Observer address.
- Secret refs (`header_refs`, `token_ref`, `connection_string_ref` and the other `*_ref` fields) should now name environment variables that start with `OBSERVER_`, such as `OBSERVER_PG_DSN`. Those always resolve, unless the name is one of the agent's own settings.
- Names without the `OBSERVER_` prefix still work but are deprecated: the agent logs a warning the first time each one supplies a value. They will stop resolving by default no earlier than agent 1.11.0 and not before 2027-04-01. Rename the variable on the agent host and in the check, or list it in `OBSERVER_PROBE_SECRET_REFS`.
- `OBSERVER_PROBE_REFS_PREFIX_ONLY=true` applies that coming default now: with no `OBSERVER_PROBE_SECRET_REFS` list, only `OBSERVER_` names resolve.
- A secret ref can no longer read the agent's own credential-bearing settings: `PROMETHEUS_SERVER_URL`, `PROMETHEUS_TENANT_ID`, `HTTP_PROXY`, `HTTPS_PROXY`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` and `AWS_SESSION_TOKEN` read as missing, unless you list them in `OBSERVER_PROBE_SECRET_REFS`.

## 1.8.4 (2026-11-21)

- DNS checks and managed probers reuse their DNS resolvers. Before, every lookup created a new one, and on Bun 1.3.6 each leaked memory: a DNS check every minute grew the agent by about 11 MB a day.
- Built on Bun 1.4.5 (was 1.4.4). Database checks use the PostgreSQL driver 4 and the MongoDB driver 7. With the MongoDB driver 7, AWS authentication takes its credentials from the environment, not from the connection string.
- TCP checks stop at their timeout when a connection attempt is never answered, instead of waiting for the operating system's retry limit.
- The `ping` command no longer inherits the agent's environment, so it never sees the agent key.
- Managed probers:
  - Every check, network self-check and call to Observer has a hard time limit, so one request that never finishes can no longer stop a check from running again.
  - A prober restarts itself when it can no longer measure: memory above `PROBER_MAX_RSS_MB` (default 384), an event loop running more than 30 seconds late, abandoned checks piling up, or no result for 10 minutes.
  - Probers report their memory, delays, queue and clock skew to Observer, so a degrading prober can be alerted on before it stops.
  - A result measured while the prober ran late is no longer reported as the target's response time.
  - Slow result uploads no longer send the same results twice or drop results that were never sent.
  - Keyword checks find text in responses whose first network chunk is larger than 4 KB.
  - The network self-check also checks DNS and passes on the first control target that answers.
  - A failing DNS resolver is reported as `dns_failed`, not as the target having no DNS answer.
  - Each check uses a fresh connection, and its `User-Agent` cannot be replaced.
  - Probers refuse to start on Bun older than 1.4.4 or with proxy variables set, and never follow a redirect with their credential.
  - Scheduling uses a monotonic clock, so a clock step no longer pauses checks.
  - `PROBER_HEARTBEAT_FILE` names a file the prober touches every 10 seconds, for a Kubernetes liveness probe.

## 1.8.3 (2026-11-10)

- The OTLP receiver accepts gzip-compressed requests, the default for the OpenTelemetry Collector and Grafana Alloy. Before, they were rejected with a 400.
- OTLP histogram quantiles, counts and means cover the time since the previous push instead of everything since the sender started. A late, older point no longer replaces a newer one.
- The read-only SQL check follows each database's own quoting rules, and also refuses row locks and `pg_notify`.
- TLS certificate checks time out on a port that never answers TLS instead of hanging.
- ICMP checks with several packets and a short timeout report results instead of an error.
- WebSocket checks wait past greeting frames for the expected reply, and match binary replies.
- DNS checks match TXT records split into several strings, and stop at their timeout.
- gRPC checks reach IPv6 addresses.
- Elasticsearch percentiles with no matching documents report no data instead of 0.
- Host CPU on macOS reports a value instead of mostly no data.
- Clearer reasons for a rejected or mismatched mTLS client certificate, redirect loops and CloudWatch permission and throttling errors.
- The local debug dashboard hides credentials in the Prometheus URL and refuses requests for other host names.
- Built on Bun 1.4.4 (was 1.3.6). HTTPS checks no longer reuse a TLS session from another check with a different client certificate or trust setting.
- `NO_PROXY` now accepts CIDR ranges (`10.0.0.0/8`), and a suffix matches only at a dot: `corp.local` no longer matches `xcorp.local`.
- A proxy that refuses the HTTPS tunnel is reported as `proxy_tunnel_failed`; before, the request could appear to succeed.

## 1.8.2 (2026-11-08)

- Managed probers check their own network every 15 seconds and hold results until a check passes, so a prober that loses its connection no longer reports its targets as down.
- Managed probers recognise bot-protection challenge pages (Cloudflare, AWS WAF, Vercel, DataDome) and mark those results, so Observer leaves that location out of the check's status instead of reading the challenge as an outage.
- Managed probers tell Observer when they cannot measure (network down, or the wrong location), so that time is recorded as an Observer probe outage.

## 1.8.1 (2026-11-08)

- When a server aborts the TLS handshake, checks now report `tls_handshake_failed` instead of
  a generic `http_error`.

## 1.8.0 (2026-11-07)

- New Helm chart in `charts/observer-agent`, published to
  `oci://ghcr.io/useobserver/charts/observer-agent`: one replica with its queue on a
  PersistentVolumeClaim, a read-only root filesystem, workload identity through
  ServiceAccount annotations, and optional Services for the heartbeat relay and OTLP receiver.
- Prerelease tags (`agent-vX.Y.Z-rc.N`) no longer move the `1`, `1.x` and `latest` image tags.
- Deploy templates for Render (`render.yaml`), Fly.io (`fly.toml`) and DigitalOcean
  (`.do/deploy.template.yaml`), plus the Railway and Dokploy template sources under
  `deploy/`. See the Deploy section of the README.
- Secret refs in a metric (`header_refs`, `metadata_refs`, `token_ref`, `connection_string_ref`
  and the other `*_ref` fields) can no longer name the agent's own credentials, such as
  `AGENT_KEY`. Such a ref now reports as missing.
- New optional `OBSERVER_PROBE_SECRET_REFS`: a comma-separated list of the env vars metrics may
  use as secret refs (a trailing `*` matches a prefix). Unset keeps the current behaviour.
- Prometheus credentials (`PROMETHEUS_PASSWORD`, `PROMETHEUS_BEARER_TOKEN`, `PROMETHEUS_HEADERS`,
  tenant id) are sent only to `PROMETHEUS_SERVER_URL`. A metric that sets its own
  `prometheus_url` on another host is queried without them.
- The agent warns at startup when `CLOUD_SERVER_URL` is plain `http://` to a non-local host.
- Database probes run in a read-only transaction and execute a single statement (Postgres and
  MySQL), and a MySQL connection string can no longer turn on multiple statements.

## 1.7.3 (2026-10-23)

- The local buffer now holds up to 200,000 samples (was 10,000), about 33 hours of cloud
  outage for 50 metrics at 30 seconds. Still configurable with `BUFFER_MAX_ROWS`.

## 1.7.2 (2026-10-22)

- Every `no_data` result is logged with its reason and how long the probe took.

## 1.7.1 (2026-10-20)

- Network errors map to one stable set of reason codes on every runtime.
- macOS host memory matches what Activity Monitor shows as Memory Used.
- Metric value units come from one shared definition.

## 1.7.0 (2026-10-15)

- Test a probe from the console before saving it, and browse CloudWatch metrics, through a
  new job queue between the agent and the cloud.
- The heartbeat no longer sends custom probe descriptions, only their names.

## 1.6.2 (2026-10-08)

- Prometheus-compatible backends (Mimir, Cortex, Thanos, VictoriaMetrics, Grafana Cloud):
  `PROMETHEUS_TENANT_ID`, `PROMETHEUS_BEARER_TOKEN` and `PROMETHEUS_HEADERS`.
- The heartbeat reports the host name.

## 1.6.1 (2026-10-08)

- HTTP probes accept `ca_cert_ref` without a client certificate.
- A plan suspension is explained in the logs instead of a bare HTTP 403.

## 1.6.0 (2026-10-06)

- Heartbeat relay: jobs without internet access can report heartbeats through the agent.
- Secret headers and gRPC metadata, read from env vars on the agent host.
- New and changed checks are picked up within one heartbeat instead of the 5-minute poll.
