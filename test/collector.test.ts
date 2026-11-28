// The collector over real HTTP, fed hand-built OTLP JSON.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createCollector, resolveStatic } from "../collector/server.ts";
import { defaultSlo } from "../collector/store.ts";
import { close, listen } from "../src/http-kit.ts";
import { HTTP_DURATION_BUCKETS } from "../src/telemetry.ts";

const NOW = 1_800_000_000_000;
let url: string;
let c: ReturnType<typeof createCollector>;

beforeEach(async () => {
  c = createCollector({ now: () => NOW, slo: defaultSlo(60) }); // page: 1m/5s
  url = await listen(c.server);
});
afterEach(async () => {
  await close(c.server);
  c.store.close();
});

const post = (path: string, body: unknown, type = "application/json") =>
  fetch(url + path, { method: "POST", headers: { "content-type": type }, body: typeof body === "string" ? body : JSON.stringify(body) });
const get = async (path: string) => {
  const res = await fetch(url + path);
  return { status: res.status, body: await res.json() };
};

const ns = (ms: number) => String(BigInt(ms) * 1_000_000n);
const kv = (o: Record<string, string | number>) =>
  Object.entries(o).map(([key, v]) => ({ key, value: typeof v === "number" ? { intValue: String(v) } : { stringValue: v } }));

function span(service: string, traceId: string, spanId: string, parentSpanId: string, startMs: number, endMs: number, extra: Record<string, unknown> = {}) {
  return {
    resourceSpans: [
      {
        resource: { attributes: kv({ "service.name": service }) },
        scopeSpans: [
          { spans: [{ traceId, spanId, parentSpanId, name: "op", kind: 2, startTimeUnixNano: ns(startMs), endTimeUnixNano: ns(endMs), ...extra }] },
        ],
      },
    ],
  };
}

/** One delta histogram point for POST /orders. `fastBucketIdx` is where the requests land. */
function hist(timeMs: number, status: number, count: number, bucketIdx = 2) {
  const buckets = new Array(HTTP_DURATION_BUCKETS.length + 1).fill("0");
  buckets[bucketIdx] = String(count);
  return {
    resourceMetrics: [
      {
        resource: { attributes: kv({ "service.name": "orders" }) },
        scopeMetrics: [
          {
            metrics: [
              {
                name: "http.server.request.duration",
                histogram: {
                  aggregationTemporality: 1,
                  dataPoints: [
                    {
                      attributes: kv({ "http.request.method": "POST", "http.route": "/orders", "http.response.status_code": status }),
                      startTimeUnixNano: ns(timeMs - 1000),
                      timeUnixNano: ns(timeMs),
                      count: String(count),
                      sum: count * 0.02,
                      bucketCounts: buckets,
                      explicitBounds: HTTP_DURATION_BUCKETS,
                    },
                  ],
                },
              },
            ],
          },
        ],
      },
    ],
  };
}

const T1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

describe("OTLP receiver", () => {
  it("accepts JSON and answers with an OTLP partialSuccess", async () => {
    const res = await post("/v1/traces", span("orders", T1, "1111111111111111", "", NOW - 10_000, NOW - 9_990));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ partialSuccess: {} });
  });

  it("refuses protobuf with 415 rather than storing garbage", async () => {
    const res = await post("/v1/traces", "\x0a\x00", "application/x-protobuf");
    expect(res.status).toBe(415);
  });

  it("400 on invalid JSON and on JSON that is not OTLP", async () => {
    expect((await post("/v1/traces", "{nope")).status).toBe(400);
    expect((await post("/v1/metrics", { resourceSpans: [] })).status).toBe(400);
    expect(c.stats.rejected).toBe(2);
  });

  it("ignores a span delivered twice (exporter retry)", async () => {
    const body = span("orders", T1, "1111111111111111", "", NOW - 10_000, NOW - 9_990);
    expect((await post("/v1/traces", body)).status).toBe(200);
    expect((await post("/v1/traces", body)).status).toBe(200); // a retry must not be answered with an error
    expect(c.stats.spans).toBe(1);
    expect((await get("/api/traces?settleMs=0")).body[0].spanCount).toBe(1);
  });
});

describe("trace API", () => {
  beforeEach(async () => {
    await post("/v1/traces", span("orders", T1, "1111111111111111", "", NOW - 10_000, NOW - 9_900));
    await post("/v1/traces", span("payments", T1, "2222222222222222", "1111111111111111", NOW - 9_980, NOW - 9_950, { status: { code: 2 } }));
    // a span whose parent never arrives
    await post("/v1/traces", span("inventory", T1, "3333333333333333", "9999999999999999", NOW - 9_990, NOW - 9_985));
  });

  it("summarises traces: duration, services, error, orphans", async () => {
    const { body } = await get("/api/traces");
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ traceId: T1, durationMs: 100, spanCount: 3, services: ["inventory", "orders", "payments"], error: true, orphans: 1 });
  });

  it("returns the waterfall in tree order with depth and offsets", async () => {
    const { body } = await get(`/api/traces/${T1}`);
    expect(body.spans.map((s: any) => [s.spanId.slice(0, 1), s.depth, s.offsetMs, s.orphan])).toEqual([
      ["1", 0, 0, false],
      ["2", 1, 20, false],
      ["3", 0, 10, true],
    ]);
  });

  it("filters by errors and by minimum duration", async () => {
    expect((await get("/api/traces?errors=1")).body).toHaveLength(1);
    expect((await get("/api/traces?minMs=500")).body).toHaveLength(0);
    expect((await get("/api/traces?service=nobody")).body).toHaveLength(0);
  });

  it("hides traces that are still arriving (last 2 s) unless asked", async () => {
    await post("/v1/traces", span("orders", "b".repeat(32), "4444444444444444", "", NOW - 500, NOW - 400));
    expect((await get("/api/traces")).body).toHaveLength(1);
    expect((await get("/api/traces?settleMs=0")).body).toHaveLength(2);
  });

  it("400 for a malformed id, 404 for an unknown one", async () => {
    expect((await get("/api/traces/xyz")).status).toBe(400);
    expect((await get(`/api/traces/${"c".repeat(32)}`)).status).toBe(404);
  });
});

describe("metrics API", () => {
  it("computes RED for a route from delta histograms in the window", async () => {
    await post("/v1/metrics", hist(NOW - 30_000, 201, 90));
    await post("/v1/metrics", hist(NOW - 20_000, 503, 10));
    await post("/v1/metrics", hist(NOW - 400_000, 201, 1000)); // outside a 300 s window
    const { body } = await get("/api/overview?window=300");
    const r = body.routes[0];
    expect(r).toMatchObject({ service: "orders", route: "/orders", count: 100, errors: 10, errorRatio: 0.1 });
    expect(r.ratePerSec).toBeCloseTo(100 / 300);
    // everything sits in bucket 2 = (0.01, 0.025]
    expect(r.p50.value).toBeGreaterThan(0.01);
    expect(r.p99.value).toBeLessThanOrEqual(0.025);
  });

  it("burn rate pages when both windows burn hot, and clears when the short one cools", async () => {
    // 50 s ago to 10 s ago: 20% errors. Budget 0.5% → burn 40 > 14.4
    for (const t of [50_000, 40_000, 30_000, 20_000, 10_000]) {
      await post("/v1/metrics", hist(NOW - t, 201, 80));
      await post("/v1/metrics", hist(NOW - t, 500, 20));
    }
    let page = (await get("/api/slo")).body.policies[0];
    expect(page.name).toBe("page");
    expect(page.availability.long.burnRate).toBeCloseTo(40);
    expect(page.availability.short.total).toBe(0); // nothing in the last 5 s
    expect(page.availability.alert).toBe(false);

    await post("/v1/metrics", hist(NOW - 2_000, 500, 30));
    page = (await get("/api/slo")).body.policies[0];
    expect(page.availability.short.burnRate).toBeCloseTo(200);
    expect(page.availability.alert).toBe(true);
  });

  it("counts slow requests against the latency SLO", async () => {
    // bucket 8 = (0.5, 0.75]: over the 0.5 s threshold
    await post("/v1/metrics", hist(NOW - 3_000, 201, 50, 8));
    await post("/v1/metrics", hist(NOW - 3_000, 201, 50, 2));
    const page = (await get("/api/slo")).body.policies[0];
    expect(page.latency.short).toMatchObject({ total: 100, bad: 50 });
    expect(page.latency.alert).toBe(true);
    expect(page.availability.alert).toBe(false);
  });
});

describe("static dashboard", () => {
  it("serves index.html for / and for deep links", async () => {
    for (const p of ["/", `/trace/${T1}`]) {
      const res = await fetch(url + p);
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toContain("text/html");
    }
  });

  it("never resolves a path outside the dashboard folder", () => {
    const root = "/srv/dash";
    expect(resolveStatic("/app.js", root)).toBe("/srv/dash/app.js");
    expect(resolveStatic(`/trace/${T1}`, root)).toBe("/srv/dash/index.html");
    for (const p of ["/../package.json", "/a/../../etc/passwd", "/..", "/../dash-evil/x"]) {
      expect(resolveStatic(p, root), p).toBeNull();
    }
  });

  it("does not serve files outside the dashboard folder over HTTP", async () => {
    for (const p of ["/../package.json", "/%2e%2e/package.json", "/..%2fpackage.json"]) {
      expect((await fetch(url + p)).status).toBe(404);
    }
  });
});
