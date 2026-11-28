# traced-orders

Three small Node services (orders → inventory, payments), instrumented with **OpenTelemetry** by hand, plus a small **OTLP/HTTP collector** with a dashboard. The dashboard shows RED metrics per route, trace waterfalls, and **SLO error-budget burn-rate alerts**.

The question behind it is the one you get during production support: *checkout is slow or failing. Where, since when, and is it bad enough to page someone?*

![Overview during a synthetic payments incident](docs/overview.png)

<img src="docs/trace-phone.png" alt="Trace waterfall on a phone: payments 503, retry, then 502 and a compensating release" width="320" />

*The trace above: payments answered 503, orders retried (`http.request.resend_count=1`), the retry failed too, so orders released the stock reservation and returned 502. All traffic is synthetic, from the demo load script.*

## What's in it

| Part | What it does |
|---|---|
| `src/http-kit.ts` | HTTP server and client wrappers. One SERVER span per request named `{method} {http.route}`, one CLIENT span per outbound call. `traceparent` is extracted and injected (W3C). Records `http.server.request.duration` and `http.client.request.duration` histograms in seconds, using the semconv buckets. |
| `src/services.ts` | **orders**: validate, reserve stock, charge the card (one retry on 503 or timeout), compensate on failure, write to SQLite inside a `db.*` span. **inventory** and **payments** are fakes with seeded fault injection (latency, slow tail, 503s). |
| `src/log.ts` | JSON log lines stamped with `trace_id`/`span_id`, with card tokens redacted. |
| `collector/` | OTLP/HTTP **JSON** receiver (`/v1/traces`, `/v1/metrics`), SQLite storage, and a read API: `/api/overview`, `/api/traces`, `/api/traces/:id`, `/api/slo`. |
| `dashboard/` | Plain HTML/CSS/JS with no build step. SLO cards, a routes table, a trace list with filters, and a waterfall with span attributes. Works on phones. Dark and light themes. |

## Run it

```bash
npm install
npm run dev          # collector + dashboard on http://127.0.0.1:4318, three services, demo load
```

The demo sends a steady stream of synthetic orders. Every 90 s, payments goes through a 30 s "incident" (35% 503s and slow responses). The SLO windows are scaled down 60× for the demo (`SLO_WINDOW_SCALE=60`), so 1 h / 5 min becomes 1 min / 5 s.

`npm run collector` runs only the collector. Any OTLP/HTTP **JSON** exporter can send to it, for example `@opentelemetry/exporter-trace-otlp-http` with `url: http://127.0.0.1:4318/v1/traces`.

## Design decisions

- **Manual instrumentation, not auto-instrumentation.** With ESM, `auto-instrumentations-node` needs a loader hook and patches `node:http` for the whole process. Writing the spans by hand keeps every attribute visible in code and lets three services share one process (dev script, tests), each with its own `service.name`. The trade-off: a third-party SDK that makes its own HTTP calls would not be traced.
- **Stable HTTP semantic conventions.** Spans and metrics use `http.request.method`, `http.route`, `http.response.status_code`, `error.type`, `url.template`, `server.address`, and `http.request.resend_count`. On the server, 4xx is *not* an error (the client got it wrong). On the client, it is. Span names never include ids, which keeps cardinality low. Unmatched routes are named just `GET`.
- **Retries and compensation show up in the trace.** Each retry attempt is its own CLIENT span. Releasing the reservation after a failed charge shows up as an event plus a `/release` call, so you can see it in the trace instead of guessing.
- **Sub-millisecond span timestamps.** SDK 3 stamps a span's start with `Date.now()`, which is whole milliseconds. If you pass a start time, it takes the *end* from `Date.now()` too. A pipeline test caught `/charge` sorted before `/reserve` in a waterfall because both started in the same millisecond. `hrNow()` now supplies both ends from `performance.timeOrigin + performance.now()`, and a test checks the ordering.
- **Cumulative or delta, both handled.** The SDK exports cumulative histograms by default. The collector subtracts each point from the previous one for the same series. A new start time, a count that went down, or a changed bucket layout means the process restarted, so that point counts as the delta (the same rule as Prometheus counter resets). The pipeline tests run under both temporalities and expect the same counts.
- **Percentiles from buckets, labelled as estimates.** p50/p95/p99 use linear interpolation inside a bucket, like `histogram_quantile`. If the rank lands in the `+Inf` bucket, the value is flagged (`>`) instead of being invented. The latency SLO threshold must be a bucket bound, or it refuses to answer.
- **Multi-window burn-rate alerts** (Google SRE workbook): page when both 1 h and 5 min burn ≥ 14.4×; ticket when both 6 h and 30 min burn ≥ 6×. The short window lets the alert clear soon after an incident ends. Fewer than 10 requests never page.
- **Whole traces only.** Three exporters flush at different times, so the trace list hides the last 2 s by default. A span whose parent never arrives is counted as an *orphan*. In steady state that usually means broken context propagation.
- **Collector hygiene.** Duplicate spans from exporter retries are ignored (`INSERT OR IGNORE` on `(trace_id, span_id)`). Protobuf gets a clear 415. The body limit is 8 MB. Data older than 6 h is pruned, and spans are capped at 200k. Static files can't be read from outside `dashboard/`.

## How it was tested

- **63 Vitest tests**, all offline:
  - `stats`: quantiles, bucket merging, delta conversion and reset detection, burn rate, alert logic.
  - `otlp`: every `AnyValue` kind, hex and base64 ids, nanosecond strings, malformed payloads.
  - `instrumentation`: the SDK's in-memory exporters. Parent/child links across services, incoming `traceparent`, semconv attributes, 4xx versus 5xx status, retry and give-up paths, timeouts, unhandled exceptions, metric units and buckets, outcome counters, log correlation and redaction.
  - `collector`: the real HTTP receiver with hand-built OTLP JSON. RED maths, burn rate firing and clearing, latency SLI, dedupe, 415/400, path guard.
  - `pipeline`: real OTLP exporters → real collector, under both temporalities. Metric counts must equal what the load generator saw. Every trace must be whole with zero orphans. A payments outage must page.
- **14 Playwright runs** (7 specs × desktop Chrome and Pixel 7) against `npm run dev`. They cover overview, waterfall, deep link and reload, the error filter, not-found, no horizontal overflow, and **axe WCAG A/AA in dark and light** with zero violations.
- **Mutation check:** 19 deliberate bugs, each applied alone. Examples: drop `traceparent` inject or extract, record ms instead of s, mark 4xx as errors, skip the cumulative subtraction, alert on either window, stop redacting, remove the path guard. **The tests caught 19/19.** Three of them first survived, which led to stronger tests: a duration test that depended on timing, a duplicate-span test that never checked the response code, and a restart test where the count drop alone hid the start-time check.
- Typecheck plus tests on **Node 22.18 and 24** (run locally on both). CI runs the same matrix and the Playwright job.

## Honest limits

- **The traffic is synthetic.** None of the numbers in the screenshots are production numbers. Faults are injected on purpose by a seeded generator.
- The collector is a **local dev stand-in**, not Tempo, Jaeger or Prometheus. It uses a single SQLite file, has no auth, and keeps no data across restarts unless `DB_PATH` is set. It accepts JSON only, not protobuf or gRPC. It ignores gauges, exponential histograms and logs. In production you would run the OpenTelemetry Collector and send to a real backend. The services don't need to change for that: they speak standard OTLP.
- Cumulative-to-delta state lives in memory: after a *collector* restart, the first point of each cumulative series counts in full, which shows up as one spike. Delta temporality avoids it.
- Logs go to stdout as JSON with trace ids. They are not exported over OTLP.
- Only `http.*` and `db.*` spans that this code creates. No auto-instrumentation, no sampling (everything is recorded), and no exemplars linking metrics to traces.
- Burn-rate windows are scaled down in the demo. The real 30-day budget maths has only been exercised with hand-built data in tests.
- The CI workflow has not run yet (no GitHub repo at the time of writing).

## License

MIT
