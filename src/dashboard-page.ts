// The agent's own page: one document, nothing loaded from elsewhere, so it also
// works on a host without internet. It draws /api/state and changes nothing.
// What it says is worked out in dashboard-view.ts; this file only lays it out.
//
// Everything that comes from the state goes in through textContent, never as
// HTML: names, targets and log lines are other people's words.

// Observer's own tones (apps/web/lib/look/palette.ts). Colour is status only.
const CSS = String.raw`
:root {
  color-scheme: light dark;
  --canvas: #e9e7e0; --surface: #f5f4f0; --raised: #fff; --hover: #efeee9;
  --line: rgb(21 20 19 / .1); --line-strong: rgb(21 20 19 / .2);
  --ink: #151413; --ink-2: #46443f; --ink-3: #64625c; --ink-4: #99978f;
  --good: #1d8a5b; --good-text: #17734b; --warn: #a87700; --warn-text: #8a6100;
  --bad: #d23b3c; --bad-text: #bf3233; --idle: #a3a19a; --dot: rgb(21 20 19 / .15);
}
@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #0b0a0a; --surface: #141313; --raised: #1b1a1a; --hover: #1b1a1a;
    --line: rgb(255 255 255 / .075); --line-strong: rgb(255 255 255 / .14);
    --ink: #f3f2ef; --ink-2: #bebcb6; --ink-3: #a09e98; --ink-4: #65635f;
    --good: #31b17e; --good-text: #3fbf8b; --warn: #ffcf44; --warn-text: #ffcf44;
    --bad: #f05253; --bad-text: #f46b6c; --idle: #5c5a56; --dot: rgb(255 255 255 / .085);
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; background: var(--canvas); color: var(--ink);
  font: 14px/1.5 Geist, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  -webkit-font-smoothing: antialiased; font-variant-numeric: tabular-nums;
}
.mono { font-family: "Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
main, header, footer { width: min(1120px, 100% - 48px); margin-inline: auto; }
h1, h2, h3, p, dl, dd, ul { margin: 0; padding: 0; }
a { color: inherit; text-decoration-color: var(--line-strong); text-underline-offset: 3px; }
a:hover { text-decoration-color: currentColor; }
button, input { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; border-radius: 6px; }
[hidden] { display: none !important; }

header { display: flex; align-items: center; gap: 10px; padding: 20px 0; font-size: 13px; color: var(--ink-3); }
header b { color: var(--ink); font-weight: 500; font-size: 14px; }
header .right { margin-left: auto; }
header svg { width: 18px; height: 18px; flex: none; }
.host { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }

.top { padding: 28px 0 24px; }
h1 { font-size: 28px; line-height: 1.2; font-weight: 500; letter-spacing: -.02em; text-wrap: balance; }
.sub { margin-top: 8px; color: var(--ink-3); }

.panel { background: var(--surface); border: 1px solid var(--line); border-radius: 12px; }
section { margin-top: 32px; }
.head { display: flex; align-items: center; gap: 12px; min-height: 32px; margin-bottom: 12px; }
h2 { font-size: 16px; font-weight: 500; letter-spacing: -.01em; }

.mark { display: inline-block; flex: none; width: 3px; height: 14px; border-radius: 1px; background: var(--idle); }
.healthy { --s: var(--good); --t: var(--good-text); }
.degraded, .warn { --s: var(--warn); --t: var(--warn-text); }
.unhealthy, .error { --s: var(--bad); --t: var(--bad-text); }
.no_data, .waiting { --s: var(--idle); --t: var(--ink-3); }
.healthy .mark, .degraded .mark, .unhealthy .mark, .no_data .mark, .warn .mark, .error .mark { background: var(--s); }

.notices { display: grid; gap: 8px; margin-bottom: 16px; list-style: none; }
.notice { display: grid; grid-template-columns: 3px 1fr; gap: 0 14px; padding: 14px 18px 14px 14px; }
.notice .mark { height: 100%; }
.notice h3 { font-size: 14px; font-weight: 500; }
.notice p { color: var(--ink-2); max-width: 88ch; }

.wire {
  display: grid; grid-template-columns: minmax(0, 1fr) minmax(32px, .5fr) minmax(0, 1fr) minmax(32px, .5fr) minmax(0, 1fr);
  align-items: center; padding: 24px;
  background-image: radial-gradient(circle at 1.5px 1.5px, var(--dot) 1px, transparent 1.1px); background-size: 6px 6px;
}
.stop { background: var(--surface); border: 1px solid var(--line-strong); border-radius: 8px; padding: 12px 14px; min-width: 0; }
.stop b { display: block; font-weight: 500; }
.stop span { display: block; color: var(--ink-3); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.stop.bad { border-color: var(--bad); }
.stop.bad span { color: var(--bad-text); }
.link { height: 3px; background: radial-gradient(circle at 1.5px 1.5px, var(--ink-3) 1.5px, transparent 1.6px) 0 0 / 6px 3px; }
.link.on { animation: run 1.2s linear infinite; }
.link.off { background-image: radial-gradient(circle at 1.5px 1.5px, var(--bad) 1.5px, transparent 1.6px); background-size: 18px 3px; }
.link.idle { opacity: .45; }
@keyframes run { to { background-position-x: 12px; } }
@media (prefers-reduced-motion: reduce) { .link.on { animation: none; } }

.seg { display: inline-flex; padding: 2px; gap: 2px; background: var(--surface); border: 1px solid var(--line); border-radius: 8px; }
.seg button { border: 0; background: none; padding: 3px 10px; border-radius: 6px; font-size: 13px; color: var(--ink-3); cursor: pointer; }
.seg button[aria-pressed="true"] { background: var(--raised); color: var(--ink); box-shadow: 0 0 0 1px var(--line); }
.seg i { font-style: normal; color: var(--ink-3); margin-left: 5px; }
input[type="search"] {
  margin-left: auto; width: 220px; max-width: 50%; padding: 5px 10px; font-size: 13px;
  background: var(--surface); border: 1px solid var(--line); border-radius: 8px;
}
input[type="search"]::placeholder { color: var(--ink-3); }

.checks { overflow: hidden; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; }
th { text-align: left; font-weight: 400; font-size: 13px; color: var(--ink-3); padding: 9px 16px; border-bottom: 1px solid var(--line); }
td { padding: 11px 16px; vertical-align: top; }
tbody + tbody { border-top: 1px solid var(--line); }
.c-status { width: 116px; } .c-runs { width: 180px; } .c-value { width: 132px; } .c-when { width: 116px; }
th.c-value, td.c-value { text-align: right; }
tr.row { cursor: pointer; }
tr.row:hover { background: var(--hover); }
.name { display: block; width: 100%; padding: 0; border: 0; background: none; text-align: left; cursor: pointer; font-weight: 500; overflow-wrap: anywhere; }
.target { display: block; color: var(--ink-3); font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.why { color: var(--ink-2); font-size: 13px; margin-top: 4px; }
.state { display: inline-flex; align-items: center; gap: 9px; white-space: nowrap; color: var(--t); }
.unit { color: var(--ink-3); }
.c-value .word { display: none; }
.dim { color: var(--ink-3); font-size: 13px; }
.runs { display: flex; justify-content: flex-start; gap: 2px; height: 16px; margin-top: 2px; }
.runs i { flex: none; width: 3px; height: 3px; align-self: flex-end; border-radius: 1px; background: var(--dot); }
.runs .h, .runs .d, .runs .u, .runs .n { height: 16px; }
.runs .h { background: var(--good); } .runs .d { background: var(--warn); } .runs .u { background: var(--bad); } .runs .n { background: var(--idle); }
.more td { padding-top: 0; padding-bottom: 16px; }
.more dl { grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 12px 24px; padding: 14px 16px; border: 1px solid var(--line); border-radius: 8px; }
.more dl > div { display: block; border: 0; padding: 0; }
.more dt { font-size: 13px; }
.more dd { text-align: left; }
.empty { padding: 28px 18px; color: var(--ink-3); }
.empty b { display: block; color: var(--ink); font-weight: 500; }
.all { display: block; width: 100%; padding: 11px; border: 0; border-top: 1px solid var(--line); background: none; cursor: pointer; color: var(--ink-2); }
.all:hover { background: var(--hover); }

.log { list-style: none; max-height: 340px; overflow: auto; padding: 6px 0; }
.log li { display: grid; grid-template-columns: 3px 74px 1fr; gap: 12px; padding: 5px 16px; align-items: baseline; }
.log .mark { height: 12px; align-self: start; margin-top: 5px; background: transparent; }
.log .warn .mark, .log .error .mark { background: var(--s); }
.log time { color: var(--ink-3); font-size: 13px; }
.log p { overflow-wrap: anywhere; }

.cards { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; align-items: start; }
.cards > div { display: grid; gap: 16px; }
.card { padding: 16px 18px 8px; }
.card h3 { font-size: 14px; font-weight: 500; margin-bottom: 6px; }
dl { display: grid; }
dl > div { display: flex; gap: 20px; justify-content: space-between; padding: 7px 0; border-top: 1px solid var(--line); }
dl > div:first-child { border-top: 0; }
dt { color: var(--ink-3); flex: none; }
dd { text-align: right; min-width: 0; overflow-wrap: anywhere; }

footer { display: flex; flex-wrap: wrap; gap: 6px 20px; padding: 28px 0 40px; color: var(--ink-3); font-size: 13px; }
.lost main > :not(.gone) { opacity: .45; }
.gone { margin-bottom: 16px; }

@media (max-width: 820px) {
  main, header, footer { width: min(1120px, 100% - 32px); }
  .c-runs, .c-when { display: none; }
  .c-status { width: 108px; } .c-value { width: 104px; }
  .cards { grid-template-columns: minmax(0, 1fr); }
  .wire { grid-template-columns: minmax(0, 1fr); padding: 18px; justify-items: stretch; }
  .link { width: 3px; height: 24px; margin-left: 24px; background: radial-gradient(circle at 1.5px 1.5px, var(--ink-3) 1.5px, transparent 1.6px) 0 0 / 3px 6px; }
  .link.on { animation: none; }
  .link.off { background-image: radial-gradient(circle at 1.5px 1.5px, var(--bad) 1.5px, transparent 1.6px); background-size: 3px 12px; }
}
@media (max-width: 520px) {
  h1 { font-size: 24px; }
  .top { padding-top: 12px; }
  .head { flex-wrap: wrap; }
  input[type="search"] { margin-left: 0; width: 100%; max-width: none; }
  th, td { padding-left: 12px; padding-right: 12px; }
  .c-status { width: 34px; }
  .c-status .word { display: none; }
  .c-value .word { display: block; color: var(--t); font-size: 13px; }
  .c-value { width: 92px; }
  .log li { grid-template-columns: 3px 1fr; gap: 0 12px; }
  .log time { grid-column: 2; }
  .log p { grid-column: 2; }
}
`;

const SCRIPT = String.raw`
"use strict";
var POLL_MS = 5000, FIRST = 100;
var $ = function (id) { return document.getElementById(id); };
var last = null, skew = 0, lost = false;
var filter = "all", term = "", all = false, loudOnly = false;
var open = new Set(), rows = new Map(), narrow = matchMedia("(max-width: 820px)");

function h(tag, props) {
  var el = document.createElement(tag);
  for (var k in props || {}) {
    if (props[k] == null || props[k] === false) continue;
    if (k === "text") el.textContent = props[k];
    else if (k === "on") for (var e in props.on) el.addEventListener(e, props.on[e]);
    else el.setAttribute(k === "cls" ? "class" : k, props[k] === true ? "" : props[k]);
  }
  for (var i = 2; i < arguments.length; i++) if (arguments[i] != null && arguments[i] !== false) el.append(arguments[i]);
  return el;
}
function fill(el) { el.replaceChildren.apply(el, Array.prototype.slice.call(arguments, 1).filter(function (x) { return x != null; })); }

// ── Words and numbers ──
var STATUS = { healthy: "Healthy", degraded: "Degraded", unhealthy: "Unhealthy", no_data: "No data", waiting: "Waiting" };
var ORDER = { unhealthy: 0, degraded: 1, no_data: 2, waiting: 3, healthy: 4 };
var KIND = { http: "HTTP", mtls_http: "HTTP, mutual TLS", tcp: "TCP", dns: "DNS", tls_cert: "Certificate", domain_expiry: "Domain name", icmp: "Ping", grpc: "gRPC", websocket: "WebSocket", database: "Database", prometheus: "Prometheus", otlp: "OpenTelemetry", cloudwatch: "CloudWatch", loki: "Loki", elasticsearch: "Elasticsearch", custom: "Custom probe", host: "This host", datadog: "Datadog", gcp_monitoring: "Google Cloud", azure_monitor: "Azure Monitor" };
var SIGN = { over: "over", under: "under", equal: "exactly" };
function num(n) {
  if (n == null) return "";
  var a = Math.abs(n);
  return n.toLocaleString("en", { maximumFractionDigits: a >= 100 ? 0 : a >= 10 ? 1 : 3 });
}
function many(n, one, more) { return num(n) + " " + (n === 1 ? one : more || one + "s"); }
function now() { return Date.now() + skew; }
function span(s) {
  s = Math.max(0, Math.round(s));
  if (s < 60) return s + "s";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}
function long(s) {
  if (s < 60) return many(Math.max(1, Math.round(s)), "second");
  if (s < 3600) return many(Math.floor(s / 60), "minute");
  if (s < 86400) return many(Math.floor(s / 3600), "hour");
  return many(Math.floor(s / 86400), "day");
}
function ago(iso) {
  var s = (now() - Date.parse(iso)) / 1000;
  return s < 2 ? "just now" : span(s) + " ago";
}
// Text with an age in it, counted on every second.
function aged(iso, before, none) {
  if (!iso) return h("span", { text: none || "Not yet" });
  return h("span", { "data-at": iso, "data-before": before || "", title: new Date(iso).toLocaleString(), text: (before || "") + ago(iso) });
}
function tick() {
  document.querySelectorAll("[data-at]").forEach(function (el) {
    var t = el.dataset.before + ago(el.dataset.at);
    if (el.textContent !== t) el.textContent = t;
  });
}
function every(min) { return min === 1 ? "every minute" : min < 1 ? "every " + Math.round(min * 60) + " seconds" : "every " + num(min) + " minutes"; }
function statusOf(d) { return d.last_status || "waiting"; }
function nameOf(d) { return d.title || d.target || KIND[d.source_type] || d.id; }
function loud(d) { var s = statusOf(d); return s !== "healthy" && s !== "waiting"; }

// ── Headline ──
function headline(s) {
  var err = s.notices.filter(function (n) { return n.level === "error"; })[0];
  if (err) return err.title;
  var n = s.definitions.length;
  if (!s.cloud.last_ok_at) return "Connecting to Observer";
  if (!s.cloud.definitions_from) return "Getting the list of checks";
  if (!n) return "Connected, with nothing to check yet";
  var bad = s.definitions.filter(loud).length;
  if (bad) return bad === n ? (n === 1 ? "The check needs a look" : "All " + n + " checks need a look") : bad + " of " + n + " checks " + (bad === 1 ? "needs" : "need") + " a look";
  var wait = s.definitions.filter(function (d) { return !d.last_status; }).length;
  if (wait) return wait === n ? "First results on their way" : (n - wait) + " of " + n + " checks have reported";
  return n === 1 ? "The check is healthy" : "All " + n + " checks are healthy";
}

function drawTop(s) {
  $("host").textContent = s.process.hostname;
  $("version").textContent = "Version " + s.process.version;
  var title = headline(s);
  if ($("title").textContent !== title) $("title").textContent = title;
  document.title = title + " · Observer Agent";
  $("sub").textContent = "Running for " + long(s.process.uptime_seconds) + ". " + (s.counters.evaluations ? many(s.counters.evaluations, "reading") + " taken, " + num(s.counters.pushes) + " sent to Observer." : "No readings yet.");
  fill.apply(null, [$("notices")].concat(s.notices.map(function (n) {
    return h("li", { cls: "panel notice " + n.level }, h("span", { cls: "mark" }), h("div", null, n.title === title ? null : h("h3", { text: n.title }), h("p", { text: n.text })));
  })));
  $("notices").hidden = !s.notices.length;
}

function drawWire(s) {
  var n = s.definitions.length, kinds = s.active_source_types.map(function (k) { return KIND[k] || k; });
  var down = s.notices.some(function (x) { return x.level === "error"; });
  var listed = s.cloud.definitions_from;
  $("w-checks").textContent = n ? many(n, "check") : listed ? "No checks" : "Checks";
  $("w-kinds").textContent = kinds.length ? kinds.slice(0, 3).join(", ") + (kinds.length > 3 ? " and " + (kinds.length - 3) + " more" : "") : listed ? "Add one in Observer" : "The list has not arrived";
  $("w-kinds").title = kinds.join(", ");
  var q = s.queue.depth;
  $("w-queue").textContent = q == null ? "The queue can't be read" : q ? many(q, "result") + " waiting" + (s.queue.oldest_age_seconds > 59 ? ", " + long(s.queue.oldest_age_seconds) : "") : "Nothing waiting";
  var c = s.cloud;
  fill($("w-cloud"), down && c.last_ok_at ? aged(c.last_ok_at, "Last heard ") : down ? h("span", { text: "Not connected" }) : aged(c.last_ok_at, "Heard ", "Connecting"));
  $("w-observer").className = "stop" + (down ? " bad" : "");
  $("w-in").className = "link " + (n ? "on" : "idle");
  $("w-out").className = "link " + (down ? "off" : c.last_ok_at ? "on" : "idle");
}

// ── Checks ──
function rule(op, v, unit) { return op && v != null ? SIGN[op] + " " + num(v) + (unit ? " " + unit : "") : "not set"; }
function pair(k, v) { return v == null || v === "" ? null : h("div", null, h("dt", { text: k }), v instanceof Node ? h("dd", null, v) : h("dd", { text: v })); }

function runsOf(d) {
  var box = h("div", { cls: "runs", role: "img", "aria-label": "The last " + d.recent.length + " runs", title: "The last runs, the newest on the right" });
  for (var i = 0; i < 30 - d.recent.length; i++) box.append(h("i"));
  for (var c of d.recent) box.append(h("i", { cls: c }));
  return box;
}
function toggle(id) { open.has(id) ? open.delete(id) : open.add(id); drawChecks(last); }

// What to do about it stands in the row while few need a look, and in the opened row when many do.
function rowOf(d, brief) {
  var st = statusOf(d), isOpen = open.has(d.id), hint = d.last_reason_hint;
  var why = st === "no_data" && d.last_reason_label ? d.last_reason_label + "." + (hint && !brief ? " " + hint : "") : null;
  var body = h("tbody", { cls: st });
  body.append(h("tr", { cls: "row", on: { click: function (e) { if (!String(getSelection())) toggle(d.id); } } },
    h("td", { cls: "c-status" }, h("span", { cls: "state" }, h("span", { cls: "mark" }), h("span", { cls: "word", text: STATUS[st] || st }))),
    h("td", null,
      h("button", { cls: "name", type: "button", "aria-expanded": String(isOpen), text: nameOf(d) }),
      h("span", { cls: "target mono", title: d.target, text: d.title ? d.target || KIND[d.source_type] || "" : KIND[d.source_type] || d.source_type }),
      why && h("p", { cls: "why", text: why })),
    h("td", { cls: "c-runs" }, runsOf(d)),
    h("td", { cls: "c-value" }, d.last_value == null || st === "no_data" ? h("span", { cls: "dim", text: "–" }) : h("span", null, num(d.last_value), d.unit ? h("span", { cls: "unit", text: " " + d.unit }) : null), h("span", { cls: "word", text: STATUS[st] || st })),
    h("td", { cls: "c-when dim" }, aged(d.last_at, "", "Not yet"))));
  if (isOpen) body.append(h("tr", { cls: "more" }, h("td", { colspan: narrow.matches ? 3 : 5 }, h("dl", null,
    pair("Kind", KIND[d.source_type] || d.source_type),
    pair("Looks at", d.target && h("span", { cls: "mono", text: d.target })),
    pair("Runs", every(d.interval_minutes)),
    pair("Sent to Observer", "on a change, and " + every(d.push_interval_minutes)),
    pair("Healthy", rule(d.healthy_operation, d.healthy_value, d.unit)),
    pair("Unhealthy", rule(d.unhealthy_operation, d.unhealthy_value, d.unit)),
    brief && hint && pair("What to do", hint),
    pair("Reason code", d.last_reason && h("span", { cls: "mono", text: d.last_reason })),
    pair("Metric ID", h("span", { cls: "mono", text: d.id }))))));
  return body;
}

function drawChecks(s) {
  var defs = s.definitions, bad = defs.filter(loud).length;
  if (!bad && filter === "loud") filter = "all";
  $("n-all").textContent = defs.length; $("n-loud").textContent = bad;
  $("f-all").setAttribute("aria-pressed", String(filter === "all"));
  $("f-loud").setAttribute("aria-pressed", String(filter === "loud"));
  $("seg").hidden = !bad || bad === defs.length;
  $("find").hidden = defs.length <= 12;
  var q = term.trim().toLowerCase();
  var shown = defs.filter(function (d) {
    return (filter === "all" || loud(d)) && (!q || (nameOf(d) + " " + d.target + " " + d.id + " " + (KIND[d.source_type] || "")).toLowerCase().includes(q));
  }).sort(function (a, b) { return ORDER[statusOf(a)] - ORDER[statusOf(b)] || nameOf(a).localeCompare(nameOf(b), "en", { numeric: true }); });
  var cut = all ? shown : shown.slice(0, FIRST);
  $("table").hidden = !cut.length;
  var none = $("none");
  none.hidden = !!cut.length;
  if (!cut.length) {
    if (defs.length) fill(none, h("b", { text: "No check matches" }), "Try another word.");
    else if (!s.cloud.definitions_from) fill(none, h("b", { text: "The list of checks has not arrived yet" }), "It comes from Observer as soon as the agent is connected.");
    else fill(none, h("b", { text: "No checks yet" }), "Create a check in Observer and choose this agent. It appears here within half a minute.");
  }
  // Only rows that changed are drawn again: hover, focus and selection stay.
  var seen = new Set(), at = $("table").tHead, brief = bad > 8;
  cut.forEach(function (d) {
    var sig = JSON.stringify(d) + open.has(d.id) + brief + narrow.matches, r = rows.get(d.id);
    seen.add(d.id);
    if (!r || r.sig !== sig) {
      var el = rowOf(d, brief), focused = r && r.el.contains(document.activeElement);
      if (r) r.el.replaceWith(el);
      rows.set(d.id, r = { sig: sig, el: el });
      if (focused) el.querySelector(".name").focus({ preventScroll: true });
    }
    if (at.nextSibling !== r.el) at.after(r.el);
    at = r.el;
  });
  rows.forEach(function (r, id) { if (!seen.has(id)) { r.el.remove(); rows.delete(id); } });
  $("all").hidden = cut.length === shown.length;
  $("all").textContent = "Show all " + shown.length + " checks";
}

// ── What happened ──
var logSig = "";
function drawLog(s) {
  var lines = s.recent_logs.filter(function (l) { return !loudOnly || l.level !== "INFO"; }).reverse();
  var sig = loudOnly + JSON.stringify(lines);
  $("l-all").setAttribute("aria-pressed", String(!loudOnly));
  $("l-loud").setAttribute("aria-pressed", String(loudOnly));
  if (sig === logSig) return;
  logSig = sig;
  fill.apply(null, [$("log")].concat(lines.length ? lines.map(function (l) {
    var d = new Date(l.timestamp);
    return h("li", { cls: l.level === "ERROR" ? "error" : l.level === "INFO" ? "" : "warn" }, h("span", { cls: "mark" }),
      h("time", { datetime: l.timestamp, title: d.toLocaleString(), text: d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false }) }), h("p", { text: l.message }));
  }) : [h("li", null, h("span"), h("time"), h("p", { cls: "dim", text: loudOnly ? "No warnings" : "Nothing yet" }))]));
}

// ── Set-up ──
function card(title) { var dl = h("dl"); for (var i = 1; i < arguments.length; i++) if (arguments[i]) dl.append(arguments[i]); return h("div", { cls: "panel card" }, h("h3", { text: title }), dl); }
// A long path or list breaks after a "/" or a comma, not inside a word.
function mono(t) {
  if (!t) return null;
  var el = h("span", { cls: "mono" });
  String(t).match(/[^/,]*[/,]*/g).forEach(function (part) { if (part) el.append(part, document.createElement("wbr")); });
  return el;
}
function drawSetup(s) {
  var p = s.process, c = s.cloud, q = s.queue, k = s.counters, o = s.otlp, r = s.heartbeat_relay || { enabled: false };
  var off = c.clock_offset_seconds;
  var key = s.config.AGENT_KEY;
  var parts = [
    card("This agent",
      pair("Version", p.version + (p.build === "official" ? "" : ", own build") + (p.commit ? " (" + p.commit.slice(0, 7) + ")" : "")),
      pair("Running since", new Date(p.agent_started_at).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })),
      pair("Host", mono(p.hostname)),
      pair("System", p.platform + ", Bun " + p.bun_version),
      pair("Memory", Math.round(p.memory_rss_mb) + " MB"),
      pair("Clock", off == null ? (c.last_ok_at ? "Right" : "Not compared yet") : long(Math.abs(off)) + (off > 0 ? " ahead" : " behind"))),
    card("Sending to Observer",
      pair("Address", mono(c.cloud_server_url)),
      pair("Last heartbeat", aged(c.last_ok_at, "", "None yet")),
      pair("Last results taken", c.last_post_ok === false ? h("span", { text: "Failed: " + c.last_post_error }) : aged(c.last_post_at, "", "None yet")),
      pair("List of checks", c.definitions_from === "last_run" ? "From the last run" : aged(c.definitions_at, "", "Not yet")),
      pair("Waiting on this machine", q.depth == null ? "Can't be read" : num(q.depth) + " of at most " + num(q.capacity)),
      pair("Kept in", q.on_disk ? mono(q.path) : "Memory only"),
      pair("Refused by Observer", num(k.refused)),
      pair("Dropped, queue full", num(k.dropped))),
    card("Sources",
      pair("Prometheus", s.prometheus.server_url ? mono(s.prometheus.server_url) : "Not set"),
      pair("OpenTelemetry receiver", o ? (o.listening ? mono(o.listening) : "Not listening") : "Starts with the first check that uses it"),
      o && pair("Data points received", num(o.data_points_received) + (o.data_points_dropped ? ", " + num(o.data_points_dropped) + " dropped" : "")),
      o && (o.rejected_auth || o.rejected_payload) ? pair("Requests refused", num(o.rejected_auth) + " with a wrong token, " + num(o.rejected_payload) + " unreadable") : null,
      pair("Heartbeat relay", r.enabled ? (r.listening ? mono(r.listening) : "Not listening") : "Off"),
      r.enabled && pair("Pings passed on", num(r.queued || 0) + (r.queue_depth ? ", " + num(r.queue_depth) + " waiting" : "")),
      pair("Custom probes", s.custom_probes.length ? s.custom_probes.join(", ") : "None")),
    card.apply(null, ["Settings on this host"].concat(s.settings.map(function (x) {
      var d = pair(x.name, x.value != null ? mono(x.value) : x.name === "AGENT_KEY" && key ? mono(key) : "Set, not shown");
      d.firstChild.className = "mono";
      return d;
    })))
  ];
  fill($("cards"), h("div", null, parts[0], parts[2]), h("div", null, parts[1], parts[3]));
}

// ── Reading the state ──
function draw(s) { drawTop(s); drawWire(s); drawChecks(s); drawLog(s); drawSetup(s); }
async function read() {
  try {
    var res = await fetch("api/state", { cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    var s = await res.json();
    skew = Date.parse(s.now) - Date.now();
    last = s; lost = false;
    document.body.classList.remove("lost");
    $("gone").hidden = true;
    $("page").hidden = false;
    draw(s);
  } catch (e) {
    lost = true;
    document.body.classList.add("lost");
    $("gone").hidden = false;
    $("gone-text").textContent = "It may have stopped, or the connection to its host is closed." + (last ? " Below is what it said at " + new Date(last.now).toLocaleTimeString([], { hour12: false }) + "." : "") + " This page keeps trying.";
  }
}
var timer = null;
async function loop() { clearTimeout(timer); if (!document.hidden) await read(); timer = setTimeout(loop, POLL_MS); }
document.addEventListener("visibilitychange", function () { if (!document.hidden) loop(); });
setInterval(function () { if (!document.hidden && !lost) tick(); }, 1000);
$("f-all").onclick = function () { filter = "all"; drawChecks(last); };
$("f-loud").onclick = function () { filter = "loud"; drawChecks(last); };
$("l-all").onclick = function () { loudOnly = false; drawLog(last); };
$("l-loud").onclick = function () { loudOnly = true; drawLog(last); };
$("find").oninput = function () { term = this.value; drawChecks(last); };
$("all").onclick = function () { all = true; drawChecks(last); };
loop();
`;

const LOGO =
  '<svg viewBox="0 0 18 18" aria-hidden="true"><rect x="2" y="3" width="3" height="12" rx="1" fill="#f05253"/><rect x="7.5" y="3" width="3" height="12" rx="1" fill="#ffcf44"/><rect x="13" y="3" width="3" height="12" rx="1" fill="#31b17e"/></svg>';

const DOCS = "https://docs.use.observer/agent/guides/read-the-dashboard";

export const DASHBOARD_PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Observer Agent</title>
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO.replace("<svg ", '<svg xmlns="http://www.w3.org/2000/svg" '))}">
<style>${CSS}</style>
</head>
<body>
<header>${LOGO}<b>Observer Agent</b><span class="host mono" id="host"></span><span class="right" id="version"></span></header>
<main>
<div class="panel notice error gone" id="gone" role="alert" hidden><span class="mark"></span><div><h3>The agent does not answer</h3><p id="gone-text"></p></div></div>
<div id="page" hidden>
<div class="top"><h1 id="title" aria-live="polite"></h1><p class="sub" id="sub"></p></div>
<ul class="notices" id="notices"></ul>
<div class="panel wire">
<div class="stop"><b id="w-checks"></b><span id="w-kinds"></span></div><div class="link" id="w-in"></div>
<div class="stop"><b>This agent</b><span id="w-queue"></span></div><div class="link" id="w-out"></div>
<div class="stop" id="w-observer"><b>Observer</b><span id="w-cloud"></span></div>
</div>
<section>
<div class="head"><h2>Checks</h2>
<div class="seg" id="seg"><button type="button" id="f-all">All<i id="n-all"></i></button><button type="button" id="f-loud">Needs a look<i id="n-loud"></i></button></div>
<input type="search" id="find" placeholder="Find a check" aria-label="Find a check"></div>
<div class="panel checks">
<table id="table"><thead><tr><th class="c-status"><span class="word">Status</span></th><th>Check</th><th class="c-runs">Last runs</th><th class="c-value">Value</th><th class="c-when">Checked</th></tr></thead></table>
<div class="empty" id="none" hidden></div>
<button type="button" class="all" id="all" hidden></button>
</div>
</section>
<section>
<div class="head"><h2>What happened</h2><div class="seg"><button type="button" id="l-all">Everything</button><button type="button" id="l-loud">Warnings</button></div></div>
<div class="panel"><ul class="log" id="log" tabindex="0" aria-label="What happened"></ul></div>
</section>
<section>
<div class="head"><h2>Set-up</h2></div>
<div class="cards" id="cards"></div>
</section>
</div>
</main>
<footer><a href="${DOCS}" target="_blank" rel="noreferrer">How to read this page</a><a href="api/state">The same as JSON</a><span>This page only shows. It changes nothing.</span></footer>
<script>${SCRIPT}</script>
</body>
</html>`;
