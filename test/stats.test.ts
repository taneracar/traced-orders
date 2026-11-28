import { describe, expect, it } from "vitest";
import {
  burnWindow,
  countAtOrBelow,
  DeltaConverter,
  mergeBuckets,
  quantile,
  seriesKey,
  shouldAlert,
} from "../collector/stats.ts";
import type { HistogramPoint } from "../collector/otlp.ts";

const B = [0.1, 0.5, 1];

describe("quantile", () => {
  it("interpolates linearly inside the bucket", () => {
    // 10 requests in (0, 0.1], 10 in (0.1, 0.5]
    expect(quantile(B, [10, 10, 0, 0], 0.5)!.value).toBeCloseTo(0.1);
    expect(quantile(B, [10, 10, 0, 0], 0.75)!.value).toBeCloseTo(0.3);
    expect(quantile(B, [10, 10, 0, 0], 0.25)!.value).toBeCloseTo(0.05);
  });

  it("skips empty buckets", () => {
    expect(quantile(B, [0, 0, 4, 0], 0.5)!.value).toBeCloseTo(0.75);
  });

  it("flags ranks that land in the +Inf bucket instead of inventing a number", () => {
    const q = quantile(B, [90, 0, 0, 10], 0.99)!;
    expect(q.overflow).toBe(true);
    expect(q.value).toBe(1);
    expect(quantile(B, [90, 0, 0, 10], 0.9)!.overflow).toBe(false);
  });

  it("returns null with no data and rejects bad q", () => {
    expect(quantile(B, [0, 0, 0, 0], 0.5)).toBeNull();
    expect(() => quantile(B, [1, 0, 0, 0], 1.5)).toThrow(RangeError);
  });

  it("p100 is the top of the highest non-empty bucket", () => {
    expect(quantile(B, [3, 2, 0, 0], 1)!.value).toBeCloseTo(0.5);
  });
});

describe("countAtOrBelow", () => {
  it("counts whole buckets up to the threshold", () => {
    expect(countAtOrBelow(B, [1, 2, 3, 4], 0.5)).toBe(3);
    expect(countAtOrBelow(B, [1, 2, 3, 4], 1)).toBe(6);
  });
  it("refuses thresholds that are not bucket bounds (the answer would be a guess)", () => {
    expect(() => countAtOrBelow(B, [1, 2, 3, 4], 0.3)).toThrow(/bucket bounds/);
  });
});

describe("mergeBuckets", () => {
  it("adds counts with equal bounds", () => {
    expect(mergeBuckets([{ bounds: B, buckets: [1, 0, 0, 1] }, { bounds: B, buckets: [0, 2, 0, 0] }]).buckets).toEqual([1, 2, 0, 1]);
  });
  it("throws when layouts differ", () => {
    expect(() => mergeBuckets([{ bounds: B, buckets: [1, 0, 0, 0] }, { bounds: [0.1], buckets: [1, 0] }])).toThrow();
  });
});

const point = (over: Partial<HistogramPoint>): HistogramPoint => ({
  service: "orders",
  metric: "http.server.request.duration",
  attributes: { "http.route": "/orders" },
  temporality: 2,
  startMs: 1000,
  timeMs: 2000,
  count: 0,
  sum: 0,
  bounds: B,
  buckets: [0, 0, 0, 0],
  ...over,
});

describe("DeltaConverter", () => {
  it("subtracts the previous cumulative point", () => {
    const d = new DeltaConverter();
    expect(d.histogram(point({ count: 3, sum: 0.3, buckets: [3, 0, 0, 0] }))!.count).toBe(3);
    const second = d.histogram(point({ timeMs: 3000, count: 5, sum: 1.3, buckets: [3, 1, 1, 0] }))!;
    expect(second.count).toBe(2);
    expect(second.sum).toBeCloseTo(1.0);
    expect(second.buckets).toEqual([0, 1, 1, 0]);
  });

  it("returns null when nothing changed", () => {
    const d = new DeltaConverter();
    d.histogram(point({ count: 3, buckets: [3, 0, 0, 0] }));
    expect(d.histogram(point({ timeMs: 3000, count: 3, buckets: [3, 0, 0, 0] }))).toBeNull();
  });

  it("treats a new start time as a process restart", () => {
    const d = new DeltaConverter();
    d.histogram(point({ count: 100, buckets: [100, 0, 0, 0] }));
    // the new process already served more than the old one: counts alone would not show the restart
    const after = d.histogram(point({ startMs: 5000, timeMs: 6000, count: 150, buckets: [150, 0, 0, 0] }))!;
    expect(after.count).toBe(150);
  });

  it("treats a count that went down as a reset even with the same start", () => {
    const d = new DeltaConverter();
    d.histogram(point({ count: 10, buckets: [10, 0, 0, 0] }));
    expect(d.histogram(point({ timeMs: 3000, count: 2, buckets: [2, 0, 0, 0] }))!.count).toBe(2);
  });

  it("keeps series apart by attributes, whatever the key order", () => {
    const d = new DeltaConverter();
    d.histogram(point({ attributes: { a: 1, b: 2 }, count: 5, buckets: [5, 0, 0, 0] }));
    const same = d.histogram(point({ attributes: { b: 2, a: 1 }, timeMs: 3000, count: 6, buckets: [6, 0, 0, 0] }))!;
    expect(same.count).toBe(1);
    const other = d.histogram(point({ attributes: { a: 9 }, count: 7, buckets: [7, 0, 0, 0] }))!;
    expect(other.count).toBe(7);
    expect(seriesKey("s", "m", { a: 1, b: 2 })).toBe(seriesKey("s", "m", { b: 2, a: 1 }));
  });

  it("passes delta points through untouched", () => {
    const d = new DeltaConverter();
    d.histogram(point({ temporality: 1, count: 5, buckets: [5, 0, 0, 0] }));
    expect(d.histogram(point({ temporality: 1, count: 5, buckets: [5, 0, 0, 0] }))!.count).toBe(5);
  });

  it("handles monotonic sums the same way", () => {
    const d = new DeltaConverter();
    const s = { service: "orders", metric: "app.orders.outcome", attributes: {}, temporality: 2, startMs: 1, timeMs: 2 };
    expect(d.sum({ ...s, value: 4 })!.value).toBe(4);
    expect(d.sum({ ...s, value: 9 })!.value).toBe(5);
    expect(d.sum({ ...s, value: 9 })).toBeNull();
    expect(d.sum({ ...s, value: 1 })!.value).toBe(1); // reset
  });
});

describe("burn rate", () => {
  it("is error ratio divided by the error budget", () => {
    const w = burnWindow("1h", 1000, 10, 0.995);
    expect(w.errorRatio).toBeCloseTo(0.01);
    expect(w.burnRate).toBeCloseTo(2);
  });

  it("is 0 with no traffic, and rejects impossible objectives", () => {
    expect(burnWindow("5m", 0, 0, 0.99).burnRate).toBe(0);
    expect(() => burnWindow("5m", 1, 0, 1)).toThrow(RangeError);
  });

  it("alerts only when both windows burn too fast", () => {
    const hot = burnWindow("1h", 1000, 100, 0.995); // burn 20
    const cold = burnWindow("5m", 100, 0, 0.995);
    expect(shouldAlert(hot, hot, 14.4)).toBe(true);
    expect(shouldAlert(hot, cold, 14.4)).toBe(false); // incident over: alert clears
    expect(shouldAlert(cold, hot, 14.4)).toBe(false); // short blip: not significant yet
  });

  it("does not page on a handful of requests", () => {
    const tiny = burnWindow("1h", 3, 3, 0.995);
    expect(shouldAlert(tiny, tiny, 14.4)).toBe(false);
  });
});
