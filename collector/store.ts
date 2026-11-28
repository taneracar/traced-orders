// SQLite storage and queries for the dev collector. Deliberately small: this
// is a local stand-in for Tempo/Jaeger + Prometheus, not a replacement.
import { DatabaseSync } from "node:sqlite";
import type { Attrs, HistogramPoint, SpanRow, SumPoint } from "./otlp.ts";
import {
  burnWindow,
  countAtOrBelow,
  DeltaConverter,
  mergeBuckets,
  quantile,
  shouldAlert,
  type BurnWindow,
  type Quantile,
} from "./stats.ts";

export interface SloConfig {
  name: string;
  service: string;
  method: string;
  route: string;
  availability: number;
  latency: { thresholdS: number; objective: number };
  /** Alert policies: [longMs, shortMs, burn threshold]. */
  policies: { name: string; longMs: number; shortMs: number; threshold: number }[];
}

const HOUR = 3_600_000;
const MIN = 60_000;

export function defaultSlo(scale = 1): SloConfig {
  return {
    name: "checkout",
    service: "orders",
    method: "POST",
    route: "/orders",
    availability: 0.995,
    latency: { thresholdS: 0.5, objective: 0.99 },
    // SRE workbook values for a 30-day budget; `scale` shrinks the windows
    // for the local demo (scale 60 turns 1h/5m into 1m/5s).
    policies: [
      { name: "page", longMs: HOUR / scale, shortMs: (5 * MIN) / scale, threshold: 14.4 },
      { name: "ticket", longMs: (6 * HOUR) / scale, shortMs: (30 * MIN) / scale, threshold: 6 },
    ],
  };
}

export interface StoreOptions {
  path?: string;
  retentionMs?: number;
  maxSpans?: number;
}

export class TelemetryStore {
  readonly db: DatabaseSync;
  private deltas = new DeltaConverter();
  private retentionMs: number;
  private maxSpans: number;

  constructor(opts: StoreOptions = {}) {
    this.db = new DatabaseSync(opts.path ?? ":memory:");
    this.retentionMs = opts.retentionMs ?? 6 * HOUR;
    this.maxSpans = opts.maxSpans ?? 200_000;
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS spans (
        trace_id TEXT NOT NULL, span_id TEXT NOT NULL, parent_span_id TEXT NOT NULL,
        service TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL,
        start_ms REAL NOT NULL, end_ms REAL NOT NULL,
        status_code INTEGER NOT NULL, status_message TEXT NOT NULL,
        attributes TEXT NOT NULL, events TEXT NOT NULL,
        PRIMARY KEY (trace_id, span_id));
      CREATE INDEX IF NOT EXISTS spans_start ON spans (start_ms);
      CREATE TABLE IF NOT EXISTS hist (
        id INTEGER PRIMARY KEY, service TEXT NOT NULL, metric TEXT NOT NULL,
        attributes TEXT NOT NULL, time_ms REAL NOT NULL, count INTEGER NOT NULL,
        sum REAL NOT NULL, bounds TEXT NOT NULL, buckets TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS hist_metric_time ON hist (metric, time_ms);
      CREATE TABLE IF NOT EXISTS sums (
        id INTEGER PRIMARY KEY, service TEXT NOT NULL, metric TEXT NOT NULL,
        attributes TEXT NOT NULL, time_ms REAL NOT NULL, value REAL NOT NULL);
      CREATE INDEX IF NOT EXISTS sums_metric_time ON sums (metric, time_ms);
    `);
  }

  /** Exporters retry on failure, so the same span can arrive twice: ignore duplicates. */
  addSpans(rows: SpanRow[]): number {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO spans VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let n = 0;
    this.db.exec("BEGIN");
    try {
      for (const s of rows) {
        const r = stmt.run(
          s.traceId, s.spanId, s.parentSpanId, s.service, s.name, s.kind, s.startMs, s.endMs,
          s.statusCode, s.statusMessage, JSON.stringify(s.attributes), JSON.stringify(s.events),
        );
        n += Number(r.changes);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    return n;
  }

  addMetrics(m: { histograms: HistogramPoint[]; sums: SumPoint[] }): void {
    const h = this.db.prepare("INSERT INTO hist (service, metric, attributes, time_ms, count, sum, bounds, buckets) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const s = this.db.prepare("INSERT INTO sums (service, metric, attributes, time_ms, value) VALUES (?, ?, ?, ?, ?)");
    this.db.exec("BEGIN");
    try {
      for (const p of m.histograms) {
        const d = this.deltas.histogram(p);
        if (d) h.run(d.service, d.metric, JSON.stringify(d.attributes), d.timeMs, d.count, d.sum, JSON.stringify(d.bounds), JSON.stringify(d.buckets));
      }
      for (const p of m.sums) {
        const d = this.deltas.sum(p);
        if (d) s.run(p.service, p.metric, JSON.stringify(p.attributes), p.timeMs, d.value);
      }
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  prune(now = Date.now()): void {
    const cutoff = now - this.retentionMs;
    this.db.prepare("DELETE FROM spans WHERE start_ms < ?").run(cutoff);
    this.db.prepare("DELETE FROM hist WHERE time_ms < ?").run(cutoff);
    this.db.prepare("DELETE FROM sums WHERE time_ms < ?").run(cutoff);
    const { n } = this.db.prepare("SELECT count(*) AS n FROM spans").get() as { n: number };
    if (n > this.maxSpans) {
      this.db
        .prepare("DELETE FROM spans WHERE rowid IN (SELECT rowid FROM spans ORDER BY start_ms LIMIT ?)")
        .run(n - this.maxSpans);
    }
  }

  private histogramsIn(metric: string, fromMs: number, toMs: number) {
    const rows = this.db
      .prepare("SELECT service, attributes, count, sum, bounds, buckets FROM hist WHERE metric = ? AND time_ms > ? AND time_ms <= ?")
      .all(metric, fromMs, toMs) as { service: string; attributes: string; count: number; sum: number; bounds: string; buckets: string }[];
    return rows.map((r) => ({
      service: r.service,
      attributes: JSON.parse(r.attributes) as Attrs,
      count: r.count,
      sum: r.sum,
      bounds: JSON.parse(r.bounds) as number[],
      buckets: JSON.parse(r.buckets) as number[],
    }));
  }

  /** RED view (rate, errors, duration) per service + route over a window. */
  overview(windowMs: number, now = Date.now()) {
    const points = this.histogramsIn("http.server.request.duration", now - windowMs, now);
    const groups = new Map<string, typeof points>();
    for (const p of points) {
      const route = String(p.attributes["http.route"] ?? "(unmatched)");
      const key = `${p.service}|${p.attributes["http.request.method"]}|${route}`;
      (groups.get(key) ?? groups.set(key, []).get(key)!).push(p);
    }
    const routes = [...groups.entries()].map(([key, ps]) => {
      const [service, method, route] = key.split("|") as [string, string, string];
      const merged = mergeBuckets(ps);
      const count = ps.reduce((a, p) => a + p.count, 0);
      const errors = ps
        .filter((p) => Number(p.attributes["http.response.status_code"]) >= 500)
        .reduce((a, p) => a + p.count, 0);
      const q = (x: number): Quantile | null => quantile(merged.bounds, merged.buckets, x);
      return {
        service,
        method,
        route,
        count,
        ratePerSec: count / (windowMs / 1000),
        errors,
        errorRatio: count ? errors / count : 0,
        meanMs: count ? (ps.reduce((a, p) => a + p.sum, 0) / count) * 1000 : 0,
        p50: q(0.5),
        p95: q(0.95),
        p99: q(0.99),
      };
    });
    routes.sort((a, b) => a.service.localeCompare(b.service) || a.route.localeCompare(b.route));

    const outcomes: Record<string, number> = {};
    const sums = this.db
      .prepare("SELECT attributes, value FROM sums WHERE metric = 'app.orders.outcome' AND time_ms > ? AND time_ms <= ?")
      .all(now - windowMs, now) as { attributes: string; value: number }[];
    for (const s of sums) {
      const o = String((JSON.parse(s.attributes) as Attrs)["app.order.outcome"] ?? "unknown");
      outcomes[o] = (outcomes[o] ?? 0) + s.value;
    }
    return { windowMs, routes, outcomes };
  }

  /** Error budget burn for one SLO, per alert policy. */
  slo(cfg: SloConfig, now = Date.now()) {
    const windowStats = (ms: number) => {
      const ps = this.histogramsIn("http.server.request.duration", now - ms, now).filter(
        (p) =>
          p.service === cfg.service &&
          p.attributes["http.route"] === cfg.route &&
          p.attributes["http.request.method"] === cfg.method,
      );
      const total = ps.reduce((a, p) => a + p.count, 0);
      const errors = ps
        .filter((p) => Number(p.attributes["http.response.status_code"]) >= 500)
        .reduce((a, p) => a + p.count, 0);
      // Latency SLI counts every request (failed ones too) against the threshold.
      const merged = mergeBuckets(ps);
      const fast = ps.length ? countAtOrBelow(merged.bounds, merged.buckets, cfg.latency.thresholdS) : 0;
      return { total, errors, slow: total - fast };
    };
    const label = (ms: number) => (ms >= HOUR ? `${ms / HOUR}h` : ms >= MIN ? `${ms / MIN}m` : `${ms / 1000}s`);
    const policies = cfg.policies.map((p) => {
      const long = windowStats(p.longMs);
      const short = windowStats(p.shortMs);
      const avail: [BurnWindow, BurnWindow] = [
        burnWindow(label(p.longMs), long.total, long.errors, cfg.availability),
        burnWindow(label(p.shortMs), short.total, short.errors, cfg.availability),
      ];
      const lat: [BurnWindow, BurnWindow] = [
        burnWindow(label(p.longMs), long.total, long.slow, cfg.latency.objective),
        burnWindow(label(p.shortMs), short.total, short.slow, cfg.latency.objective),
      ];
      return {
        name: p.name,
        threshold: p.threshold,
        availability: { long: avail[0], short: avail[1], alert: shouldAlert(avail[0], avail[1], p.threshold) },
        latency: { long: lat[0], short: lat[1], alert: shouldAlert(lat[0], lat[1], p.threshold) },
      };
    });
    return { slo: cfg, policies };
  }

  /** Most recent traces with a summary row each. */
  traces(opts: { limit?: number; service?: string; errorsOnly?: boolean; minMs?: number; startedBefore?: number } = {}) {
    const ids = this.db
      .prepare(
        `SELECT trace_id, min(start_ms) AS start, max(end_ms) - min(start_ms) AS dur, max(status_code = 2) AS err
           FROM spans GROUP BY trace_id
         HAVING (? IS NULL OR sum(service = ?) > 0) AND (? = 0 OR err = 1) AND dur >= ? AND start <= ?
         ORDER BY start DESC LIMIT ?`,
      )
      .all(opts.service ?? null, opts.service ?? null, opts.errorsOnly ? 1 : 0, opts.minMs ?? 0, opts.startedBefore ?? Number.MAX_SAFE_INTEGER, opts.limit ?? 50) as {
      trace_id: string;
    }[];
    return ids.map(({ trace_id }) => this.summarise(this.spansOf(trace_id)));
  }

  spansOf(traceId: string) {
    return (
      this.db.prepare("SELECT * FROM spans WHERE trace_id = ? ORDER BY start_ms").all(traceId) as Record<string, any>[]
    ).map((r) => ({
      traceId: r.trace_id as string,
      spanId: r.span_id as string,
      parentSpanId: r.parent_span_id as string,
      service: r.service as string,
      name: r.name as string,
      kind: r.kind as string,
      startMs: r.start_ms as number,
      endMs: r.end_ms as number,
      statusCode: r.status_code as number,
      statusMessage: r.status_message as string,
      attributes: JSON.parse(r.attributes) as Attrs,
      events: JSON.parse(r.events) as { name: string; timeMs: number; attributes: Attrs }[],
    }));
  }

  private summarise(spans: ReturnType<TelemetryStore["spansOf"]>) {
    const ids = new Set(spans.map((s) => s.spanId));
    const roots = spans.filter((s) => !s.parentSpanId);
    // A span whose parent never arrived: either still in someone's export
    // buffer, or context propagation is broken somewhere.
    const orphans = spans.filter((s) => s.parentSpanId && !ids.has(s.parentSpanId));
    const start = Math.min(...spans.map((s) => s.startMs));
    const end = Math.max(...spans.map((s) => s.endMs));
    const root = roots[0] ?? orphans[0] ?? spans[0]!;
    return {
      traceId: root.traceId,
      root: `${root.service}: ${root.name}`,
      status: root.attributes["http.response.status_code"] ?? null,
      startMs: start,
      durationMs: end - start,
      spanCount: spans.length,
      services: [...new Set(spans.map((s) => s.service))].sort(),
      error: spans.some((s) => s.statusCode === 2),
      orphans: orphans.length,
    };
  }

  /** Spans in tree order with depth and offset, ready for a waterfall. */
  trace(traceId: string) {
    const spans = this.spansOf(traceId);
    if (!spans.length) return null;
    const children = new Map<string, typeof spans>();
    const ids = new Set(spans.map((s) => s.spanId));
    const tops: typeof spans = [];
    for (const s of spans) {
      if (s.parentSpanId && ids.has(s.parentSpanId)) {
        (children.get(s.parentSpanId) ?? children.set(s.parentSpanId, []).get(s.parentSpanId)!).push(s);
      } else tops.push(s);
    }
    const t0 = Math.min(...spans.map((s) => s.startMs));
    const out: (typeof spans[number] & { depth: number; offsetMs: number; durationMs: number; orphan: boolean })[] = [];
    const walk = (s: typeof spans[number], depth: number) => {
      out.push({
        ...s,
        depth,
        offsetMs: s.startMs - t0,
        durationMs: s.endMs - s.startMs,
        orphan: !!s.parentSpanId && !ids.has(s.parentSpanId),
      });
      for (const c of children.get(s.spanId) ?? []) walk(c, depth + 1);
    };
    tops.forEach((s) => walk(s, 0));
    return { summary: this.summarise(spans), spans: out };
  }

  close(): void {
    this.db.close();
  }
}
