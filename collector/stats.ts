// Pure maths behind the dashboard: cumulative → delta conversion, quantiles
// from explicit-bucket histograms, and SLO error-budget burn rates.

import type { Attrs, HistogramPoint, SumPoint } from "./otlp.ts";
import { TEMPORALITY } from "./otlp.ts";

export function seriesKey(service: string, metric: string, attributes: Attrs): string {
  const sorted = Object.keys(attributes)
    .sort()
    .map((k) => [k, attributes[k]]);
  return `${service}\u0000${metric}\u0000${JSON.stringify(sorted)}`;
}

export interface DeltaHistogram {
  key: string;
  service: string;
  metric: string;
  attributes: Attrs;
  timeMs: number;
  count: number;
  sum: number;
  bounds: number[];
  buckets: number[];
}

interface CumulativeState {
  startMs: number;
  count: number;
  sum: number;
  buckets: number[];
  bounds: string;
}

/**
 * Turns histogram points into deltas. Delta points pass through. For a
 * cumulative series the previous point is subtracted; a new startTime, a
 * changed bucket layout, or a count that went down means the process
 * restarted, so the point itself is the delta (Prometheus does the same on
 * counter resets). Without this, a restarted service would show negative
 * traffic or a huge spike.
 */
export class DeltaConverter {
  private hist = new Map<string, CumulativeState>();
  private sums = new Map<string, { startMs: number; value: number }>();

  histogram(p: HistogramPoint): DeltaHistogram | null {
    const key = seriesKey(p.service, p.metric, p.attributes);
    const base = { key, service: p.service, metric: p.metric, attributes: p.attributes, timeMs: p.timeMs, bounds: p.bounds };
    if (p.temporality !== TEMPORALITY.CUMULATIVE) {
      return { ...base, count: p.count, sum: p.sum, buckets: p.buckets };
    }
    const prev = this.hist.get(key);
    const boundsKey = p.bounds.join(",");
    this.hist.set(key, { startMs: p.startMs, count: p.count, sum: p.sum, buckets: p.buckets, bounds: boundsKey });
    const reset =
      !prev ||
      prev.startMs !== p.startMs ||
      prev.bounds !== boundsKey ||
      p.count < prev.count ||
      p.buckets.some((b, i) => b < (prev.buckets[i] ?? 0));
    if (reset) return { ...base, count: p.count, sum: p.sum, buckets: p.buckets };
    if (p.count === prev.count) return null; // nothing new in this interval
    return {
      ...base,
      count: p.count - prev.count,
      sum: p.sum - prev.sum,
      buckets: p.buckets.map((b, i) => b - (prev.buckets[i] ?? 0)),
    };
  }

  sum(p: SumPoint): { key: string; value: number } | null {
    const key = seriesKey(p.service, p.metric, p.attributes);
    if (p.temporality !== TEMPORALITY.CUMULATIVE) return { key, value: p.value };
    const prev = this.sums.get(key);
    this.sums.set(key, { startMs: p.startMs, value: p.value });
    if (!prev || prev.startMs !== p.startMs || p.value < prev.value) return { key, value: p.value };
    const d = p.value - prev.value;
    return d === 0 ? null : { key, value: d };
  }
}

/** Sum bucket arrays that share the same bounds. Throws on a layout mismatch. */
export function mergeBuckets(points: { bounds: number[]; buckets: number[] }[]): { bounds: number[]; buckets: number[] } {
  if (points.length === 0) return { bounds: [], buckets: [] };
  const bounds = points[0]!.bounds;
  const buckets = new Array<number>(bounds.length + 1).fill(0);
  for (const p of points) {
    if (p.bounds.length !== bounds.length || p.bounds.some((b, i) => b !== bounds[i])) {
      throw new Error("cannot merge histograms with different bucket bounds");
    }
    p.buckets.forEach((c, i) => (buckets[i]! += c));
  }
  return { bounds, buckets };
}

export interface Quantile {
  value: number;
  /** True when the rank fell in the +Inf bucket: the real value is larger. */
  overflow: boolean;
}

/**
 * Quantile estimate from bucket counts, linear inside the bucket (the same
 * method as Prometheus histogram_quantile). The first bucket's lower edge is
 * taken as 0, which holds for durations. The answer is only as good as the
 * buckets: with bounds 0.25 and 0.5, "p95 = 0.4" means "somewhere in 0.25-0.5".
 */
export function quantile(bounds: number[], buckets: number[], q: number): Quantile | null {
  if (q < 0 || q > 1) throw new RangeError("q must be in [0, 1]");
  const total = buckets.reduce((a, b) => a + b, 0);
  if (total === 0) return null;
  const rank = q * total;
  let cum = 0;
  for (let i = 0; i < buckets.length; i++) {
    const c = buckets[i]!;
    if (c > 0 && cum + c >= rank) {
      if (i === bounds.length) return { value: bounds[bounds.length - 1] ?? 0, overflow: true };
      const lo = i === 0 ? 0 : bounds[i - 1]!;
      const hi = bounds[i]!;
      return { value: lo + (hi - lo) * ((rank - cum) / c), overflow: false };
    }
    cum += c;
  }
  return { value: bounds[bounds.length - 1] ?? 0, overflow: true };
}

/** Requests at or under `threshold`, counted only from whole buckets. */
export function countAtOrBelow(bounds: number[], buckets: number[], threshold: number): number {
  const idx = bounds.indexOf(threshold);
  if (idx === -1) throw new Error(`latency threshold ${threshold} must be one of the bucket bounds`);
  let n = 0;
  for (let i = 0; i <= idx; i++) n += buckets[i]!;
  return n;
}

export interface BurnWindow {
  /** e.g. "1h" */
  label: string;
  total: number;
  bad: number;
  errorRatio: number;
  /** errorRatio / (1 - objective); 1 = spending budget exactly on schedule. */
  burnRate: number;
}

export function burnWindow(label: string, total: number, bad: number, objective: number): BurnWindow {
  if (objective <= 0 || objective >= 1) throw new RangeError("objective must be in (0, 1)");
  const errorRatio = total === 0 ? 0 : bad / total;
  return { label, total, bad, errorRatio, burnRate: errorRatio / (1 - objective) };
}

/**
 * Multi-window, multi-burn-rate alert (Google SRE workbook, ch. 5): page only
 * when both the long window (is it significant?) and the short window (is it
 * still happening?) burn faster than the threshold. The short window is what
 * lets the alert clear soon after the incident ends.
 */
export function shouldAlert(long: BurnWindow, short: BurnWindow, threshold: number, minRequests = 10): boolean {
  if (long.total < minRequests) return false;
  return long.burnRate >= threshold && short.burnRate >= threshold;
}
