// Dashboard: plain JS modules, no build step. Talks to the collector's /api.
const $ = (sel) => document.querySelector(sel);

const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k === "style") node.setAttribute("style", v);
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== false) node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c instanceof Node ? c : String(c));
  return node;
};

export function fmtMs(ms) {
  if (ms == null || Number.isNaN(ms)) return "–";
  if (ms < 1) return `${ms.toFixed(2)} ms`;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}
const fmtQ = (q) => (q ? `${q.overflow ? ">" : ""}${fmtMs(q.value * 1000)}` : "–");
const pct = (x) => `${(x * 100).toFixed(x > 0 && x < 0.01 ? 2 : 1)}%`;

async function getJson(path) {
  const res = await fetch(path, { cache: "no-store" });
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

// ---------------------------------------------------------------- overview

function renderSlo(data) {
  const { slo, policies } = data;
  $("#slo-sub").textContent = `${slo.method} ${slo.route} · availability ${pct(slo.availability)} · ${pct(slo.latency.objective)} under ${slo.latency.thresholdS * 1000} ms`;
  const card = (title, sli, policy) =>
    el(
      "article",
      { class: `slo-card${sli.alert ? " alert" : ""}`, "data-testid": `slo-${policy.name}-${title.toLowerCase()}` },
      el("header", {}, el("h3", {}, `${title} · ${policy.name}`), el("span", { class: `badge ${sli.alert ? "bad" : "ok"}` }, sli.alert ? "ALERT" : "ok")),
      el(
        "dl",
        {},
        ...[sli.long, sli.short].flatMap((w) => [
          el("dt", {}, `burn ${w.label}`),
          el("dd", { class: w.burnRate >= policy.threshold ? "hot" : "" }, `${w.burnRate.toFixed(1)}×`, el("small", {}, ` ${w.bad}/${w.total}`)),
        ]),
      ),
      el("p", { class: "rule" }, `alerts when both ≥ ${policy.threshold}×`),
    );
  $("#slo").replaceChildren(...policies.flatMap((p) => [card("Availability", p.availability, p), card("Latency", p.latency, p)]));
}

function renderRed(data) {
  const rows = data.routes.map((r) =>
    el(
      "tr",
      { class: r.errors ? "has-errors" : "" },
      el("td", {}, el("span", { class: `svc svc-${r.service}` }, r.service)),
      el("td", { class: "mono" }, `${r.method} ${r.route}`),
      el("td", { class: "num" }, r.ratePerSec.toFixed(2)),
      el("td", { class: `num${r.errors ? " hot" : ""}` }, r.errors ? `${r.errors} (${pct(r.errorRatio)})` : "0"),
      el("td", { class: "num" }, fmtQ(r.p50)),
      el("td", { class: "num" }, fmtQ(r.p95)),
      el("td", { class: "num" }, fmtQ(r.p99)),
    ),
  );
  if (!rows.length) rows.push(el("tr", {}, el("td", { colspan: "7", class: "empty" }, "No requests in this window yet.")));
  $("#red tbody").replaceChildren(...rows);
  const outcomes = Object.entries(data.outcomes).sort((a, b) => b[1] - a[1]);
  $("#outcomes").replaceChildren(
    ...outcomes.map(([k, v]) => el("span", { class: `chip ${k === "placed" ? "" : "warn"}` }, `${k.replace("_", " ")} `, el("b", {}, v))),
  );
}

function renderTraces(list) {
  const items = list.map((t) =>
    el(
      "li",
      {},
      el(
        "a",
        { href: `/trace/${t.traceId}`, class: `trace${t.error ? " err" : ""}`, onclick: (e) => go(e, `/trace/${t.traceId}`) },
        el("span", { class: `status s${String(t.status ?? "").slice(0, 1)}` }, t.status ?? "?"),
        el("span", { class: "root" }, t.root),
        el("span", { class: "meta" }, `${t.spanCount} spans · ${t.services.join(", ")}${t.orphans ? ` · ${t.orphans} orphan` : ""}`),
        el("span", { class: "dur" }, fmtMs(t.durationMs)),
      ),
    ),
  );
  if (!items.length) items.push(el("li", { class: "empty" }, "No traces match."));
  $("#traces").replaceChildren(...items);
}

async function refreshOverview() {
  const w = $("#window").value;
  const f = new FormData($("#filters"));
  const q = new URLSearchParams({ limit: "30", minMs: String(f.get("minMs") || 0) });
  if (f.get("errors")) q.set("errors", "1");
  if (f.get("service")) q.set("service", String(f.get("service")));
  const [overview, slo, traces] = await Promise.all([
    getJson(`/api/overview?window=${w}`),
    getJson("/api/slo"),
    getJson(`/api/traces?${q}`),
  ]);
  renderSlo(slo);
  renderRed(overview);
  renderTraces(traces);
}

// --------------------------------------------------------------- waterfall

async function showTrace(id) {
  const t = await getJson(`/api/traces/${id}`).catch(() => null);
  $("#trace-id").textContent = id;
  if (!t) {
    $("#trace-title").textContent = "Trace not found";
    $("#waterfall").replaceChildren(el("p", { class: "empty" }, "It may have been pruned, or not arrived yet."));
    return;
  }
  const total = Math.max(t.summary.durationMs, 0.001);
  $("#trace-title").textContent = `${t.summary.root} · ${fmtMs(t.summary.durationMs)}`;
  document.title = `${t.summary.root} · traced-orders`;
  const rows = t.spans.map((s) => {
    const left = (s.offsetMs / total) * 100;
    const width = Math.max((s.durationMs / total) * 100, 0.4);
    const attrs = Object.entries(s.attributes);
    return el(
      "details",
      { class: `span${s.statusCode === 2 ? " err" : ""}`, style: `--depth:${s.depth}` },
      el(
        "summary",
        {},
        el("span", { class: "label" }, el("span", { class: `svc svc-${s.service}` }, s.service), " ", s.name, s.orphan ? el("em", {}, " (parent missing)") : null),
        el("span", { class: "track", "aria-hidden": "true" }, el("span", { class: `bar svc-bg-${s.service}`, style: `left:${left}%;width:${width}%` })),
        el("span", { class: "dur" }, fmtMs(s.durationMs)),
      ),
      el(
        "dl",
        { class: "attrs" },
        el("dt", {}, "kind"),
        el("dd", {}, s.kind),
        el("dt", {}, "span id"),
        el("dd", { class: "mono" }, s.spanId),
        ...attrs.flatMap(([k, v]) => [el("dt", {}, k), el("dd", { class: "mono" }, typeof v === "string" ? v : JSON.stringify(v))]),
        ...s.events.flatMap((e) => [el("dt", {}, "event"), el("dd", {}, `${e.name} ${e.attributes["exception.message"] ?? ""}`)]),
      ),
    );
  });
  $("#waterfall").replaceChildren(...rows);
}

// ------------------------------------------------------------------ router

let timer;
function route() {
  const m = /^\/trace\/([0-9a-f]{32})$/.exec(location.pathname);
  $("#overview-view").hidden = !!m;
  $("#trace-view").hidden = !m;
  clearInterval(timer);
  if (m) {
    showTrace(m[1]);
    $("#trace-title").focus?.();
  } else {
    document.title = "traced-orders · telemetry";
    refreshOverview().catch(console.error);
    if ($("#live").checked) timer = setInterval(() => refreshOverview().catch(console.error), 2000);
  }
}

function go(e, path) {
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.button === 1) return;
  e.preventDefault();
  history.pushState(null, "", path);
  route();
  window.scrollTo(0, 0);
}

$("#back").addEventListener("click", (e) => go(e, "/"));
$("#window").addEventListener("change", () => refreshOverview());
$("#live").addEventListener("change", route);
$("#filters").addEventListener("input", () => refreshOverview());
$("#filters").addEventListener("submit", (e) => e.preventDefault());
window.addEventListener("popstate", route);
$("#trace-title").tabIndex = -1;
route();
