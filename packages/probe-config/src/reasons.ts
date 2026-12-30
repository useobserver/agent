// What a "no data" reason code means, in words. The codes are the wire contract:
// the agent sends them, the cloud stores them. The words are for people, and
// this is their one source: the agent's own dashboard shows them, and so does
// the console (apps/web/lib/probe-reasons.ts, which adds the reasons that only
// the cloud writes).
//
// A new code in the agent needs an entry here. apps/web/tests/probe-reasons.test.ts
// reads every code out of the agent's source and fails on one without. A code
// that is renamed keeps its old name in AGENT_REASON_ALIASES, so that stored
// history and older agents still read well.
//
// No imports: client components of the console use this file.

export interface ReasonCopy {
  /** Short, in sentence case, shown in place of the code. */
  label: string;
  /** One or two sentences: what it means, and what to do. */
  hint?: string;
  tone?: "info" | "warn" | "error";
}

export const AGENT_REASONS: Record<string, ReasonCopy> = {
  // HTTP probe
  body_mismatch: {
    label: "Body match failed",
    hint: "The response body did not contain the configured match string. The first 1 MB is read (by agents up to 1.9.0, the first 4 KB).",
    tone: "warn",
  },
  json_body_too_large: {
    label: "Response body too large for JSON extraction",
    hint: "The body exceeded 10 MB. Use a dedicated probe endpoint that returns just the metric.",
    tone: "warn",
  },
  ETIMEDOUT: {
    label: "Request timed out",
    hint: "The probe didn't finish within the configured timeout.",
    tone: "warn",
  },
  ECONNREFUSED: {
    label: "Connection refused",
    hint: "The target refused the TCP connection. Service down, wrong port, or firewall.",
    tone: "error",
  },
  ENOTFOUND: {
    label: "DNS lookup failed",
    hint: "The hostname could not be resolved.",
    tone: "error",
  },
  EAI_AGAIN: {
    label: "DNS lookup temporarily failed",
    hint: "The resolver returned a transient error. Usually self-heals on the next tick.",
    tone: "warn",
  },
  http_error: {
    label: "HTTP request failed",
    hint: "The agent could not complete the request. Send the same request from the agent's host (for example with curl) to see the error.",
    tone: "error",
  },

  // Network / TLS (normalised by apps/agent/src/sources/net-errors.ts)
  ECONNRESET: {
    label: "Connection reset",
    hint: "The target closed the connection before answering. Often a crashing service, a proxy dropping the request, or a plain-text port spoken to over TLS.",
    tone: "error",
  },
  EHOSTUNREACH: {
    label: "Host unreachable",
    hint: "The agent has no network route to the target. Check routing, VPN and firewall rules between the agent and the host.",
    tone: "error",
  },
  connect_failed: {
    label: "Could not connect",
    hint: "The agent could not open a connection to the target. Check that the host and port are right and reachable from the agent.",
    tone: "error",
  },
  ENODATA: {
    label: "No DNS records of that type",
    hint: "The name exists but has no records of the requested type.",
    tone: "warn",
  },
  ESERVFAIL: {
    label: "DNS server failure",
    hint: "The resolver answered SERVFAIL. Often a broken DNSSEC chain or an unreachable authoritative server.",
    tone: "error",
  },
  EREFUSED: {
    label: "DNS query refused",
    hint: "The resolver refused the query. It may not allow recursion for the agent's address.",
    tone: "error",
  },
  CERT_HAS_EXPIRED: {
    label: "Server certificate expired",
    hint: "The target's TLS certificate is past its expiry date. Renew it, or turn off TLS verification for this probe if you accept the risk.",
    tone: "error",
  },
  CERT_NOT_YET_VALID: {
    label: "Server certificate not yet valid",
    hint: "The certificate's start date is in the future. Check the certificate, or the agent host's clock.",
    tone: "error",
  },
  DEPTH_ZERO_SELF_SIGNED_CERT: {
    label: "Self-signed server certificate",
    hint: "The target presents a self-signed certificate. Provide its CA with ca_cert_ref, or turn off TLS verification for this probe.",
    tone: "error",
  },
  SELF_SIGNED_CERT_IN_CHAIN: {
    label: "Untrusted certificate chain",
    hint: "The chain ends in a root the agent doesn't trust (often a private CA). Provide the CA with ca_cert_ref.",
    tone: "error",
  },
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: {
    label: "Certificate chain incomplete",
    hint: "The agent couldn't verify the server certificate, usually because the server doesn't send its intermediate certificates.",
    tone: "error",
  },
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: {
    label: "Certificate issuer unknown",
    hint: "The certificate's issuer isn't in the agent's trust store. Provide the CA with ca_cert_ref, or fix the server's chain.",
    tone: "error",
  },
  ERR_TLS_CERT_ALTNAME_INVALID: {
    label: "Certificate name mismatch",
    hint: "The server certificate isn't valid for the hostname the probe connects to. Check the URL or the certificate's names.",
    tone: "error",
  },
  tls_handshake_failed: {
    label: "TLS handshake failed",
    hint: "The agent and the target could not agree on a TLS session. Check that the port speaks TLS and supports a modern protocol version.",
    tone: "error",
  },
  proxy_tunnel_failed: {
    label: "Proxy refused the connection",
    hint: "The agent's HTTPS_PROXY would not open a tunnel to this host. Allow the host on the proxy, or list it in NO_PROXY if the agent should reach it directly.",
    tone: "error",
  },
  tcp_error: {
    label: "TCP connection failed",
    hint: "The connection failed with an error the agent doesn't classify. Try connecting to the host and port from the agent's host (for example with nc) to see the error.",
    tone: "error",
  },
  tls_error: {
    label: "TLS connection failed",
    hint: "The TLS connection failed with an error the agent doesn't classify. Connect from the agent's host (for example with openssl s_client) to see the error.",
    tone: "error",
  },
  dns_error: {
    label: "DNS query failed",
    hint: "The resolver returned an error the agent doesn't classify. Query the resolver from the agent's host (for example with dig) to see the error.",
    tone: "error",
  },

  // mTLS
  mtls_ref_missing: {
    label: "mTLS env var not set on the agent",
    hint: "The certificate / key environment variable named in the config isn't set on the agent host. Export it and restart the agent — or, if you entered certificate content into the field, replace it with the NAME of the env var that holds it.",
    tone: "error",
  },
  mtls_handshake_failed: {
    label: "mTLS handshake failed",
    hint: "The TLS handshake failed for a reason the agent couldn't categorise. Check the server's client-auth requirements, and connect from the agent's host with the same client certificate to see the error.",
    tone: "error",
  },
  mtls_file_unreadable: {
    label: "mTLS cert file unreadable",
    hint: "The env var points at a file path the agent can't read. Check the path and file permissions.",
    tone: "error",
  },
  mtls_cert_parse_failed: {
    label: "Client certificate didn't parse",
    hint: "The PEM material isn't a valid certificate. Verify it's the cert, not the key, and that it's complete.",
    tone: "error",
  },
  mtls_key_parse_failed: {
    label: "Client private key didn't parse",
    hint: "The PEM material isn't a valid private key. PKCS#1, PKCS#8, and EC keys are supported.",
    tone: "error",
  },
  mtls_weak_key: {
    label: "Client key too weak",
    hint: "RSA keys under 2048 bits are rejected. Reissue the client certificate with a stronger key.",
    tone: "error",
  },
  mtls_cert_expired: {
    label: "Client certificate expired",
    hint: "The client certificate's validity period has passed. Reissue and update the env var on the agent.",
    tone: "error",
  },
  mtls_incomplete: {
    label: "mTLS config incomplete",
    hint: "Both the client certificate and private key env vars must be set together.",
    tone: "error",
  },
  mtls_server_cert_expired: {
    label: "Server certificate expired",
    hint: "The endpoint's TLS certificate has expired. This is a server-side problem, not the client cert.",
    tone: "error",
  },
  mtls_server_verify_failed: {
    label: "Couldn't verify the server certificate",
    hint: "The server's cert didn't validate against the configured CA (or the system trust store). Set the CA cert env var if the server uses a private CA.",
    tone: "error",
  },
  mtls_client_cert_rejected: {
    label: "Server rejected the client certificate",
    hint: "The handshake failed: the server didn't accept the client cert. This is the server's trust decision, not your cert's validity — confirm the cert chains to a CA the server trusts for client auth and isn't revoked.",
    tone: "error",
  },
  mtls_key_mismatch: {
    label: "Client key doesn't match the certificate",
    hint: "The private key env var holds a key for a different certificate. Point it at the key the client certificate was issued for.",
    tone: "error",
  },
  too_many_redirects: {
    label: "Too many redirects",
    hint: "The URL kept redirecting past the agent's limit of 5. Check for a redirect loop, or point the check at the final URL.",
    tone: "error",
  },

  // Prometheus probe
  prometheus_url_missing: {
    label: "No Prometheus server configured",
    hint: "The agent has no Prometheus server configured (PROMETHEUS_SERVER_URL). Configure it or switch this metric to an active probe type.",
    tone: "error",
  },
  no_data_for_query: {
    label: "Query returned no data",
    hint: "The PromQL query evaluated to an empty result. The series may not exist yet, or the time range excluded all samples.",
    tone: "info",
  },
  Unauthorized: {
    label: "Prometheus rejected the request",
    hint: "Authentication or authorization failed. Check the agent's Prometheus credentials (basic auth or PROMETHEUS_BEARER_TOKEN) and, for Grafana Mimir, PROMETHEUS_TENANT_ID.",
    tone: "error",
  },
  BadQuery: {
    label: "PromQL query rejected",
    hint: "Prometheus parsed the query as invalid. Test it in the Prometheus UI first.",
    tone: "error",
  },
  PromUpstream: {
    label: "Prometheus upstream error",
    hint: "Prometheus returned a 5xx. Usually transient.",
    tone: "warn",
  },
  DNS: {
    label: "DNS lookup failed",
    hint: "The agent could not resolve the Prometheus hostname.",
    tone: "error",
  },
  AgentInternal: {
    label: "Agent error",
    hint: "An unexpected error in the agent while running the check. Run the same request from the agent's host to see the underlying error, and update the agent if it persists.",
    tone: "error",
  },

  // ICMP ping
  icmp_privilege_denied: {
    label: "ICMP needs elevated privilege",
    hint: "The agent can't send ICMP. Grant CAP_NET_RAW (Linux) or run with the documented capability. See the ICMP probe guide.",
    tone: "error",
  },
  icmp_unavailable: {
    label: "ping not available on the agent",
    hint: "The agent host has no usable `ping` binary. Install iputils-ping (Linux) or add it to the agent image.",
    tone: "error",
  },
  icmp_dns_failed: {
    label: "Host didn't resolve",
    hint: "The hostname couldn't be resolved to an address. Check the name and the agent's DNS.",
    tone: "warn",
  },
  icmp_all_timeout: {
    label: "All pings timed out",
    hint: "No ICMP echo replies came back. The host may be down, or the network blocks ICMP. Try a TCP probe if ICMP is filtered.",
    tone: "warn",
  },
  icmp_error: {
    label: "Ping failed",
    hint: "The ping command failed for an uncategorised reason. Run ping against the host by hand on the agent's host to see the error.",
    tone: "error",
  },

  // Secret headers (header_refs, http + websocket)
  header_ref_missing: {
    label: "Secret header env var not set on the agent",
    hint: "A header in header_refs names an environment variable that isn't set (or is blank) on the agent host, so the probe was not sent. Export it on the agent process and restart the agent. Check every variable named in the probe's header_refs.",
    tone: "error",
  },
  header_ref_invalid: {
    label: "Secret header value is invalid",
    hint: "The env var named in header_refs contains a line break or control character, which isn't allowed in an HTTP header. Fix the value on the agent host and restart the agent.",
    tone: "error",
  },

  // Secret gRPC metadata (metadata_refs, grpc)
  metadata_ref_missing: {
    label: "Secret metadata env var not set on the agent",
    hint: "A key in metadata_refs names an environment variable that isn't set (or is blank) on the agent host, so the health check was not sent. Export it on the agent process and restart the agent. Check every variable named in the probe's metadata_refs.",
    tone: "error",
  },
  metadata_ref_invalid: {
    label: "Secret metadata value is invalid",
    hint: "The env var named in metadata_refs contains a line break, control character, or non-ASCII character, which gRPC metadata doesn't allow. Fix the value on the agent host and restart the agent.",
    tone: "error",
  },

  // WebSocket
  ws_open_failed: {
    label: "WebSocket connection failed",
    hint: "The socket never opened. The endpoint refused the connection, the handshake was rejected, or the URL is wrong. Connect from the agent's host with a WebSocket client to see the error.",
    tone: "error",
  },
  ws_handshake_timeout: {
    label: "WebSocket handshake timed out",
    hint: "The connection didn't open within the timeout. The endpoint may be slow, unreachable, or not speaking WebSocket on that path.",
    tone: "warn",
  },
  ws_reply_timeout: {
    label: "No WebSocket reply in time",
    hint: "The socket opened and the message was sent, but no matching reply arrived before the timeout. Check the endpoint echoes or responds to the configured message.",
    tone: "warn",
  },
  ws_closed_early: {
    label: "WebSocket closed before the reply",
    hint: "The endpoint closed the connection before sending the awaited reply. Connect from the agent's host with a WebSocket client to see the close code.",
    tone: "warn",
  },
  ws_reply_mismatch: {
    label: "WebSocket reply didn't match",
    hint: "A reply arrived but didn't contain the configured expected message. Verify the endpoint's response format.",
    tone: "warn",
  },

  // gRPC health check
  grpc_health_unknown: {
    label: "Health status UNKNOWN",
    hint: "The service answered the health check with UNKNOWN. It hasn't decided its own status yet, or is mid-startup. Re-check shortly.",
    tone: "warn",
  },
  grpc_service_unknown: {
    label: "gRPC service not registered",
    hint: "The named service isn't registered with the server's health service. Check the service name (leave it blank to check overall server health).",
    tone: "error",
  },
  grpc_unimplemented: {
    label: "Server doesn't implement health checks",
    hint: "The target returned UNIMPLEMENTED. Add the standard grpc.health.v1.Health service to the server, or probe a different endpoint.",
    tone: "error",
  },
  grpc_unavailable: {
    label: "gRPC server unavailable",
    hint: "The connection failed (refused, DNS, or network). Distinct from an auth or TLS error. Confirm the host:port and that the server is up.",
    tone: "error",
  },
  grpc_timeout: {
    label: "gRPC health check timed out",
    hint: "The Check call didn't complete within the timeout. The server may be slow or unreachable.",
    tone: "warn",
  },
  grpc_unauthenticated: {
    label: "gRPC authentication failed",
    hint: "The server rejected the call as unauthenticated. Check the secret metadata (for example the authorization entry) and the env var it names on the agent host.",
    tone: "error",
  },
  grpc_permission_denied: {
    label: "gRPC permission denied",
    hint: "Authenticated but not authorized to call the health service. Check the credential's permissions.",
    tone: "error",
  },
  grpc_tls_failed: {
    label: "gRPC TLS handshake failed",
    hint: "The TLS handshake to the server failed. Verify the TLS mode, and set the CA cert env var if the server uses a private CA.",
    tone: "error",
  },
  grpc_ca_unreadable: {
    label: "gRPC CA certificate unreadable",
    hint: "The env var named for the CA certificate is unset or points at an unreadable file on the agent. Check the name and file permissions.",
    tone: "error",
  },
  grpc_error: {
    label: "gRPC health check failed",
    hint: "An uncategorised gRPC error. Call the health service from the agent's host (for example with grpcurl) to see the status code and detail.",
    tone: "error",
  },

  // Custom probe
  custom_probe_not_found: {
    label: "Custom probe not registered",
    hint: "No probe with this name is registered on the agent. Check the name, and confirm the agent that runs it has been redeployed with the probe.",
    tone: "error",
  },
  custom_probe_config_invalid: {
    label: "Custom probe config rejected",
    hint: "The probe's own config schema rejected the supplied config. Check the JSON against what the probe expects.",
    tone: "error",
  },
  custom_probe_timeout: {
    label: "Custom probe timed out",
    hint: "The probe didn't finish within its timeout. Optimise the probe or raise the timeout (max 30s).",
    tone: "warn",
  },
  custom_probe_error: {
    label: "Custom probe threw an error",
    hint: "The probe function raised an exception. Run the probe function locally to see the exception, fix it in the agent code and redeploy.",
    tone: "error",
  },
  custom_probe_bad_return: {
    label: "Custom probe returned a non-number",
    hint: "A probe must return a finite number, or { value, metadata }. Check what the function returns.",
    tone: "error",
  },

  // Loki log-derived
  loki_not_aggregation: {
    label: "LogQL query isn't a metric",
    hint: "The query returned log lines, not a number. Wrap it in an aggregation like count_over_time, rate, or sum(...). See the Loki source guide.",
    tone: "error",
  },
  loki_no_data: {
    label: "Loki query returned no data",
    hint: "No log events matched in the query window. May be a label / filter typo, or genuinely no events.",
    tone: "info",
  },
  loki_multiple_series: {
    label: "Loki query returned multiple series",
    hint: "The query produced more than one label set. Aggregate further (sum without (…)) so it returns a single value.",
    tone: "error",
  },
  loki_unreachable: {
    label: "Loki unreachable",
    hint: "The agent couldn't connect to the Loki base URL (refused, DNS, or network). Distinct from an auth or query error.",
    tone: "error",
  },
  loki_timeout: {
    label: "Loki query timed out",
    hint: "The query didn't finish within the timeout. Narrow the time range or simplify the query.",
    tone: "warn",
  },
  loki_unauthorized: {
    label: "Loki rejected the request",
    hint: "401/403 from Loki. Check the auth mode + the token/password env var on the agent, and the tenant ID for multi-tenant Loki.",
    tone: "error",
  },
  loki_auth_ref_missing: {
    label: "Loki auth env var not set",
    hint: "The env var named for the bearer token / basic password isn't set on the agent. Export it and restart the agent.",
    tone: "error",
  },
  loki_query_error: {
    label: "Loki rejected the query",
    hint: "Loki returned a 400/422. The LogQL is invalid; test it in the Loki / Grafana explore view to see the error.",
    tone: "error",
  },
  loki_server_error: {
    label: "Loki server error",
    hint: "Loki returned a 5xx. Usually transient; check Loki's own health if it persists.",
    tone: "warn",
  },
  loki_bad_response: {
    label: "Unexpected Loki response",
    hint: "The query succeeded but didn't return a vector/scalar the probe can read. Use an instant metric query.",
    tone: "warn",
  },
  loki_error: {
    label: "Loki query failed",
    hint: "An uncategorised error talking to Loki. Run the query against Loki from the agent's host (for example with logcli or curl) to see the error.",
    tone: "error",
  },

  // Elasticsearch / OpenSearch
  es_agg_not_found: {
    label: "Aggregation not found in the response",
    hint: "The aggregation name doesn't appear in Elasticsearch's response. Check the name matches a key under `aggs`. Run the query in Kibana / Dev Tools to see the names it returns.",
    tone: "error",
  },
  es_agg_unsupported: {
    label: "Aggregation has no numeric value",
    hint: "The named aggregation didn't return a single number. Use a metric aggregation (value_count, sum, avg, cardinality, percentiles + a percentile).",
    tone: "error",
  },
  es_no_data: {
    label: "Aggregation returned no value",
    hint: "The aggregation value was null (often zero matching documents on avg/min/max). value_count returns 0; metric aggs over an empty set return null.",
    tone: "info",
  },
  es_index_not_found: {
    label: "Index not found",
    hint: "Elasticsearch returned 404 for the index pattern. Check the index name / wildcard exists.",
    tone: "error",
  },
  es_unreachable: {
    label: "Elasticsearch unreachable",
    hint: "The agent couldn't connect to the base URL (refused, DNS, network). Distinct from an auth or query error.",
    tone: "error",
  },
  es_timeout: {
    label: "Elasticsearch query timed out",
    hint: "The search didn't finish within the timeout. Narrow the query window or simplify the aggregation.",
    tone: "warn",
  },
  es_unauthorized: {
    label: "Elasticsearch rejected the request",
    hint: "401/403 from Elasticsearch. Check the auth mode + the token / password / API key env var on the agent.",
    tone: "error",
  },
  es_auth_ref_missing: {
    label: "Elasticsearch auth env var not set",
    hint: "The env var named for the token / password / API key isn't set on the agent. Export it and restart the agent.",
    tone: "error",
  },
  es_query_error: {
    label: "Elasticsearch rejected the query",
    hint: "A 400/422 from Elasticsearch. The Query DSL is invalid. Test it in Kibana / Dev Tools to see the parser error.",
    tone: "error",
  },
  es_server_error: {
    label: "Elasticsearch server error",
    hint: "Elasticsearch returned a 5xx. Usually transient; check the cluster health if it persists.",
    tone: "warn",
  },
  es_bad_response: {
    label: "Unexpected Elasticsearch response",
    hint: "The search succeeded but didn't contain the expected aggregations block.",
    tone: "warn",
  },
  es_error: {
    label: "Elasticsearch query failed",
    hint: "An uncategorised error talking to Elasticsearch. Run the query against Elasticsearch from the agent's host (for example with curl) to see the error.",
    tone: "error",
  },

  // TCP / DNS / TLS probes
  expected_value_mismatch: {
    label: "DNS record didn't match",
    hint: "The resolved value didn't contain the configured expected value.",
    tone: "warn",
  },
  no_cert: {
    label: "TLS handshake failed",
    hint: "The agent couldn't obtain a certificate from the target.",
    tone: "error",
  },
  bad_cert_date: {
    label: "TLS certificate has no expiry",
    hint: "The certificate's notAfter field couldn't be parsed.",
    tone: "warn",
  },

  // Domain name expiry
  domain_not_found: {
    label: "Domain not registered",
    hint: "The registry does not know this name. Check how it is written.",
    tone: "error",
  },
  domain_expiry_unpublished: {
    label: "The registry does not publish the date",
    hint: "Some country endings, .de and .es among them, keep the expiry date to themselves. Your registrar can remind you instead.",
    tone: "warn",
  },
  domain_lookup_rate_limited: {
    label: "The registry asks us to slow down",
    hint: "Too many questions came from this address. The agent asks again in a quarter of an hour.",
    tone: "warn",
  },
  domain_lookup_failed: {
    label: "The registry did not answer properly",
    hint: "The agent asks again in a quarter of an hour. It needs to reach data.iana.org and the registry over HTTPS, and TCP port 43 for endings without RDAP.",
    tone: "warn",
  },

  // JSON path extraction
  json_parse_failed: {
    label: "Response body isn't valid JSON",
    hint: "The agent couldn't parse the response. Check the Content-Type and the body shape.",
    tone: "warn",
  },
  json_path_invalid: {
    label: "JSONPath expression is invalid",
    hint: "Test the path against the response body locally before deploying.",
    tone: "error",
  },
  json_path_no_match: {
    label: "JSONPath matched nothing",
    hint: "Verify the field exists in the response and the path is spelled correctly.",
    tone: "warn",
  },
  json_path_multi_match: {
    label: "JSONPath matched multiple values",
    hint: "Use an array index or filter to pick exactly one value.",
    tone: "warn",
  },
  json_path_non_numeric: {
    label: "Extracted value isn't numeric",
    hint: "Booleans cast to 0/1; everything else fails. Cast inside the source if you control it.",
    tone: "warn",
  },
  json_path_unsupported_type: {
    label: "Extracted value is an array, object, or null",
    hint: "The path must point at a leaf scalar.",
    tone: "warn",
  },
  json_path_too_complex: {
    label: "JSONPath needs too much work on this response",
    hint: "Recursive descent (..), wildcards or unions multiplied over a large or deeply nested response. Use a direct path such as $.data.items[0].value.",
    tone: "warn",
  },

  // OTLP receiver
  otlp_receiver_disabled: {
    label: "OTLP receiver disabled on the agent",
    hint: "The agent was started with OBSERVER_OTLP_DISABLE=true. Restart with that variable unset.",
    tone: "error",
  },
  otlp_no_samples: {
    label: "No OTLP samples received yet",
    hint: "Verify the sender is pushing to the right port and the metric name matches exactly.",
    tone: "info",
  },
  otlp_stale: {
    label: "OTLP samples are stale",
    hint: "The most recent matching sample is older than the configured staleness window. The sender may have stopped pushing.",
    tone: "warn",
  },
  otlp_aggregation_unavailable: {
    label: "No value for the chosen aggregation",
    hint: "A gauge or a sum has no count or percentiles: choose latest, sum or mean. A histogram has no latest, mean or percentiles while it is empty, and no percentiles when its buckets can't be read.",
    tone: "warn",
  },
  otlp_invalid_json: {
    label: "OTLP payload isn't valid JSON",
    hint: "Check the exporter is configured with encoding: json. Protobuf encoding returns HTTP 415.",
    tone: "error",
  },
  otlp_malformed_payload: {
    label: "OTLP payload shape is malformed",
    hint: "The body parsed as JSON but didn't contain a `resourceMetrics` array.",
    tone: "error",
  },

  // CloudWatch
  cloudwatch_no_data: {
    label: "CloudWatch returned no data",
    hint: "Verify the dimensions match the metric exactly. CloudWatch matches on the full dimension set.",
    tone: "info",
  },
  cloudwatch_access_denied: {
    label: "AWS IAM access denied",
    hint: "The agent's role lacks cloudwatch:GetMetricData against this metric.",
    tone: "error",
  },
  cloudwatch_throttled: {
    label: "AWS is rate-limiting the agent",
    hint: "Raise the period for non-critical metrics or split the load across agents.",
    tone: "warn",
  },
  cloudwatch_invalid_parameter: {
    label: "Invalid CloudWatch parameter",
    hint: "Usually a dimension CloudWatch doesn't recognise or a statistic the metric doesn't support.",
    tone: "error",
  },
  cloudwatch_resource_not_found: {
    label: "Metric not found in CloudWatch",
    hint: "The namespace, metric name, and dimension combination doesn't exist in this region and account.",
    tone: "error",
  },
  cloudwatch_expired_credentials: {
    label: "AWS credentials expired",
    hint: "The STS session expired. The SDK refreshes automatically on the next tick.",
    tone: "info",
  },
  cloudwatch_server_error: {
    label: "AWS returned a server error",
    hint: "Transient. Check the AWS service health dashboard if it persists.",
    tone: "warn",
  },
  cloudwatch_error: {
    label: "CloudWatch returned an error",
    hint: "An uncategorised AWS error. Check the AWS service health dashboard.",
    tone: "error",
  },
  // Cloud metric sources whose readers have not shipped yet. Each one removes
  // its own code when it lands.
  datadog_not_implemented: {
    label: "Datadog source not available yet",
    hint: "This agent registers the Datadog source but cannot read it yet. Upgrade the agent to the release that ships it.",
    tone: "info",
  },
  gcp_monitoring_not_implemented: {
    label: "Google Cloud Monitoring source not available yet",
    hint: "This agent registers the Google Cloud Monitoring source but cannot read it yet. Upgrade the agent to the release that ships it.",
    tone: "info",
  },
  azure_monitor_not_implemented: {
    label: "Azure Monitor source not available yet",
    hint: "This agent registers the Azure Monitor source but cannot read it yet. Upgrade the agent to the release that ships it.",
    tone: "info",
  },

  // SQL probe
  db_dsn_missing: {
    label: "Database connection string missing",
    hint: "The env var named in connection_string_ref is not set on the agent. Add it where the agent runs (its container, unit file or plist) and restart the agent.",
    tone: "error",
  },
  db_query_not_allowed: {
    label: "Query rejected by the SELECT-only parser",
    hint: "The query failed the safety check. The parser only accepts a single SELECT or WITH … SELECT.",
    tone: "error",
  },
  db_empty_result: {
    label: "Query returned zero rows",
    hint: "Change the query so it always returns one row, or add a coalesce to handle the empty case.",
    tone: "warn",
  },
  db_multi_row: {
    label: "Query returned more than one row",
    hint: "Reduce with count / max / sum or add LIMIT 1 so the probe gets a single scalar.",
    tone: "error",
  },
  db_multi_column: {
    label: "Query returned more than one column",
    hint: "Project to a single column. The probe contract is one scalar per query.",
    tone: "error",
  },
  db_null_value: {
    label: "Query returned NULL",
    hint: "Wrap in coalesce(value, 0) if zero is the right fallback, or filter the NULL upstream.",
    tone: "warn",
  },
  db_non_numeric: {
    label: "Query result isn't numeric",
    hint: "Cast inside the query (::int, ::numeric, CAST(... AS UNSIGNED)). Booleans cast to 0/1.",
    tone: "warn",
  },
  db_timeout: {
    label: "Query exceeded statement timeout",
    hint: "Optimize the query or raise statement_timeout_ms (max 30 s).",
    tone: "warn",
  },
  db_access_denied: {
    label: "Database role lacks SELECT privilege",
    hint: "Grant SELECT on the table to the read-only role the agent uses.",
    tone: "error",
  },
  db_auth_failed: {
    label: "Database authentication failed",
    hint: "The DSN's username or password is wrong, or the role doesn't exist.",
    tone: "error",
  },
  db_syntax_error: {
    label: "Query has a syntax error",
    hint: "Test the query directly against the database before saving the metric.",
    tone: "error",
  },
  db_connection_failed: {
    label: "Database unreachable",
    hint: "Network error reaching the database. Check firewall rules and DNS from the agent host.",
    tone: "error",
  },
  db_invalid_timeout: {
    label: "Statement timeout is invalid",
    hint: "An internal error caused a non-finite timeout. Update the agent, and report it to Observer support if it persists.",
    tone: "error",
  },
  db_error: {
    label: "Database returned an error",
    hint: "Uncategorised driver error. Run the query from the agent's host with the database's own client to see the underlying error.",
    tone: "error",
  },

  // Dispatcher
  unknown_source_type: {
    label: "Unknown probe type",
    hint: "The agent doesn't know how to dispatch this source_type. Likely an older agent against a newer cloud.",
    tone: "error",
  },
  invalid_config: {
    label: "Probe configuration is invalid",
    hint: "Edit the metric and fix the highlighted fields. The agent rejects the config before it runs.",
    tone: "error",
  },
  push_source_init_failed: {
    label: "Receiver could not start",
    hint: "Usually a port collision. Free the port or change the receiver's listen address. If the receiver listens on more than its own host, set OBSERVER_OTLP_BEARER_TOKEN too.",
    tone: "error",
  },
  push_source_read_failed: {
    label: "Receiver read failed",
    hint: "An error during a push-source read. Restart the agent, and update it if the error persists.",
    tone: "error",
  },
  not_implemented: {
    label: "Probe runtime not implemented",
    hint: "This source type is reserved in the schema but doesn't have an agent runtime yet.",
    tone: "warn",
  },

  // Config
  invalid_url: {
    label: "Invalid URL",
    hint: "The configured URL could not be parsed. Fix the metric's source configuration.",
    tone: "warn",
  },
  invalid_url_scheme: {
    label: "Unsupported URL scheme",
    hint: "Only http:// and https:// URLs are supported for HTTP probes.",
    tone: "warn",
  },
  dns_resolver_invalid: {
    label: "Invalid DNS resolver",
    hint: "The custom resolver in the probe configuration is not a valid address.",
    tone: "warn",
  },
  grpc_metadata_invalid: {
    label: "Invalid gRPC metadata",
    hint: "A metadata key or value in the probe configuration is not valid. Fix the metric's gRPC metadata entries.",
    tone: "warn",
  },
  invalid_prometheus_url: {
    label: "Invalid Prometheus URL",
    hint: "The agent's PROMETHEUS_SERVER_URL is not a valid URL. Fix the agent's environment configuration.",
    tone: "error",
  },
  prometheus_auth_conflict: {
    label: "Conflicting Prometheus auth",
    hint: "The agent has both a bearer token and basic auth set (or PROMETHEUS_HEADERS repeats one of them). Keep one in the agent's environment; the agent log names the variables.",
    tone: "error",
  },
  prometheus_headers_invalid: {
    label: "Invalid PROMETHEUS_HEADERS",
    hint: "The agent's PROMETHEUS_HEADERS is neither a JSON object nor a \"Name: value; Name2: value\" list. The agent log names the problem.",
    tone: "error",
  },
  prom_bad_response: {
    label: "Unreadable Prometheus response",
    hint: "The query endpoint answered with something that isn't JSON. Check that PROMETHEUS_SERVER_URL points at the Prometheus API, not a login page or proxy.",
    tone: "error",
  },
  prom_multiple_series: {
    label: "Query returned multiple series",
    hint: "The PromQL result has more than one series; Observer needs a single scalar. Aggregate (sum/avg/max) or add label matchers so exactly one series returns.",
    tone: "warn",
  },
  source_threw: {
    label: "Probe crashed",
    hint: "The source runtime threw an unexpected error. The agent recovered and will retry. Run the same request from the agent's host to see the underlying error, and update the agent if it persists.",
    tone: "error",
  },

  // Host metrics (agent's own host)
  host_cpu_unavailable: {
    label: "CPU usage unavailable",
    hint: "The agent couldn't read CPU counters on its host.",
    tone: "warn",
  },
  host_memory_unavailable: {
    label: "Memory usage unavailable",
    hint: "The agent couldn't read memory counters on its host.",
    tone: "warn",
  },
  host_filesystem_unavailable: {
    label: "Filesystem usage unavailable",
    hint: "The agent couldn't read the configured mountpoint. Check the path exists on the agent host (inside the container, if it runs in one).",
    tone: "warn",
  },
  host_network_unavailable: {
    label: "Network throughput unavailable",
    hint: "The agent couldn't read interface counters, or the configured interface doesn't exist on its host.",
    tone: "warn",
  },
  host_metric_unsupported_platform: {
    label: "Not supported on this platform",
    hint: "This host metric isn't available on the agent's operating system. Network throughput is Linux only.",
    tone: "info",
  },
  host_unknown_metric: {
    label: "Unknown host metric",
    hint: "The agent doesn't know this host metric. Update the agent.",
    tone: "warn",
  },
  host_read_error: {
    label: "Host metric read failed",
    hint: "Reading the host counters failed unexpectedly. Check that the agent can read the system counters (/proc on Linux).",
    tone: "error",
  },

  // Agent runtime
  non_finite_value: {
    label: "Value is not a number",
    hint: "The source returned NaN or infinity, which can't be compared to thresholds.",
    tone: "warn",
  },
  unknown: {
    label: "Unknown failure",
    hint: "The agent recorded a failure without a cause. Update the agent, and report it to Observer support if it persists.",
    tone: "warn",
  },
  test_timeout: {
    label: "Test timed out",
    hint: "The test run didn't finish in time. The target may be slow, or the timeout too short.",
    tone: "warn",
  },
  agent_error: {
    label: "Agent error",
    hint: "The agent failed while running this request. Check the agent log.",
    tone: "error",
  },

  // Outside-in prober (managed checks from the public internet)
  dns_failed: {
    label: "DNS lookup failed",
    hint: "The prober couldn't resolve the hostname with public DNS. Internal names aren't reachable from hosted checks.",
    tone: "error",
  },
  dns_no_answer: {
    label: "Hostname has no address",
    hint: "Public DNS returned no A or AAAA records for the name.",
    tone: "error",
  },
  source_not_allowed_in_prober: {
    label: "Check type not available as a hosted check",
    hint: "Hosted checks run HTTP, TCP, DNS, TLS certificate and ping only. Use an in-network agent for this source.",
    tone: "warn",
  },
  icmp_unavailable_on_prober: {
    label: "Ping not available on this prober",
    hint: "This prober can't send ICMP. Use a TCP or HTTP check instead.",
    tone: "warn",
  },
  redirect_invalid: {
    label: "Invalid redirect",
    hint: "The target redirected to a Location that isn't a valid URL.",
    tone: "warn",
  },
  redirect_scheme_not_allowed: {
    label: "Redirect to a non-HTTP URL",
    hint: "The target redirected to a scheme other than http or https, which checks don't follow.",
    tone: "warn",
  },
  target_not_allowed: {
    label: "Target not allowed",
    hint: "The agent refuses cloud metadata service addresses. Set OBSERVER_PROBE_ALLOW_METADATA_TARGETS=true on the agent to check one on purpose.",
    tone: "warn",
  },
  url_credentials_not_allowed: {
    label: "URL contains credentials",
    hint: "Hosted checks don't send user:password in URLs, including on redirects.",
    tone: "warn",
  },
  invalid_host: {
    label: "Invalid host",
    hint: "The host isn't a valid domain name or IP address.",
    tone: "warn",
  },
  host_not_fqdn: {
    label: "Host is not a full domain name",
    hint: "Hosted checks need a fully qualified name, like api.example.com.",
    tone: "warn",
  },
  host_internal: {
    label: "Internal host name",
    hint: "Hosted checks run from the public internet and can't reach internal names. Use an in-network agent.",
    tone: "warn",
  },
  host_not_public: {
    label: "Target is not public",
    hint: "Hosted checks only reach public addresses. Use an in-network agent for private targets.",
    tone: "warn",
  },
  invalid_resolver: {
    label: "Invalid DNS resolver",
    hint: "Hosted DNS checks need a public resolver IP on port 53.",
    tone: "warn",
  },
  resolver_not_public: {
    label: "Resolver is not public",
    hint: "Hosted DNS checks can only query public resolvers.",
    tone: "warn",
  },

  // Generic / fallback
  no_data: {
    label: "No data",
    hint: "The probe didn't produce a measurable value on the last tick.",
    tone: "info",
  },
};

// Codes that older agents (or older versions of a source) emit, mapped to
// the key whose copy they now share (LEGACY_REASONS first, then AGENT_REASONS). Kept
// so stored history and not-yet-upgraded agents still render properly.
export const AGENT_REASON_ALIASES: Record<string, string> = {
  // Raw Bun socket codes, emitted by agents before net-error normalisation.
  // Bun's fetch reports a refused port AND an unresolvable host as
  // ConnectionRefused, so it gets its own copy rather than ECONNREFUSED's.
  ConnectionRefused: "ConnectionRefused",
  ConnectionFailed: "connect_failed",
  FailedToOpenSocket: "connect_failed",
  ConnectionClosed: "ECONNRESET",
  ConnectionResetByPeer: "ECONNRESET",
  BrokenPipe: "ECONNRESET",
  ConnectionTimedOut: "ETIMEDOUT",
  ConnectionTimeout: "ETIMEDOUT",
  Timeout: "ETIMEDOUT",
  TimeoutError: "ETIMEDOUT",
  AbortError: "ETIMEDOUT",
  // Raw Node / c-ares codes, now folded by the agent.
  EPIPE: "ECONNRESET",
  ECONNABORTED: "ETIMEDOUT",
  ESOCKETTIMEDOUT: "ETIMEDOUT",
  ETIMEOUT: "ETIMEDOUT",
  ENETUNREACH: "EHOSTUNREACH",
  ENETDOWN: "EHOSTUNREACH",
  EHOSTDOWN: "EHOSTUNREACH",
  EADDRNOTAVAIL: "connect_failed",
  EAI_NONAME: "ENOTFOUND",
  EAI_NODATA: "ENOTFOUND",
  EAI_FAIL: "ENOTFOUND",
  CERT_UNTRUSTED: "SELF_SIGNED_CERT_IN_CHAIN",
  UNABLE_TO_GET_ISSUER_CERT: "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  HOSTNAME_MISMATCH: "ERR_TLS_CERT_ALTNAME_INVALID",
  // Renamed codes.
  no_prometheus_url: "prometheus_url_missing",
  body_too_large: "json_body_too_large",
};

// Copy only an old code needs (no current code means the same thing).
export const LEGACY_REASONS: Record<string, ReasonCopy> = {
  ConnectionRefused: {
    label: "Could not connect",
    hint: "The connection was refused, or the hostname did not resolve (older agents report both the same way). Check the host, port and DNS from the agent.",
    tone: "error",
  },
};

// Prefix patterns. The dispatcher walks these in order when the code has no entry of its own.
export const AGENT_REASON_PREFIXES: Array<{
  prefix: string;
  build: (rest: string) => ReasonCopy;
}> = [
  {
    prefix: "unexpected_status:",
    build: (rest) => ({
      label: `Unexpected HTTP status (${rest})`,
      hint: "The answer's status code is not one this check accepts. Which ones it accepts is set in the check (expected_status).",
      tone: "warn",
    }),
  },
  {
    // Outside-in prober: a target that is (or resolves to) a non-public
    // address. rest is the block reason, e.g. loopback, private, cloud_metadata.
    prefix: "target_not_public:",
    build: (rest) => ({
      label: `Target is not public (${rest.replace(/_/g, " ")})`,
      hint: "Hosted checks only reach public addresses, and refuse a name if any of its DNS answers is private. Use an in-network agent for this target.",
      tone: "warn",
    }),
  },
  {
    // Outside-in prober refused the check config itself (validateOutsideInConfig).
    prefix: "refused:",
    build: (rest) => ({
      label: `Check refused by the prober (${rest.replace(/_/g, " ")})`,
      hint: "The prober re-validates every hosted check and refused this one. Edit the check to fix the named problem.",
      tone: "warn",
    }),
  },
  // Any other TLS / OpenSSL code from an older agent (current agents fold
  // these into tls_handshake_failed).
  { prefix: "ERR_TLS_", build: () => AGENT_REASONS.tls_handshake_failed },
  { prefix: "ERR_SSL_", build: () => AGENT_REASONS.tls_handshake_failed },
];

// Own keys only: a code like "constructor" must not hit Object.prototype.
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);

/** The words for a code the agent sends, or null for one it doesn't know. */
export function agentReason(code: string): ReasonCopy | null {
  if (own(AGENT_REASONS, code)) return AGENT_REASONS[code];
  if (own(AGENT_REASON_ALIASES, code)) {
    const target = AGENT_REASON_ALIASES[code];
    return LEGACY_REASONS[target] ?? AGENT_REASONS[target] ?? null;
  }
  for (const p of AGENT_REASON_PREFIXES) {
    if (code.startsWith(p.prefix)) return p.build(code.slice(p.prefix.length));
  }
  return null;
}
