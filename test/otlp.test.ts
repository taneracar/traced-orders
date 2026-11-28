import { describe, expect, it } from "vitest";
import { anyValue, nanosToMs, normaliseId, OtlpError, parseMetrics, parseTraces } from "../collector/otlp.ts";

const TRACE = "5b8efff798038103d269b633813fc60c";
const SPAN = "eee19b7ec3c1b174";

const tracesBody = (span: Record<string, unknown>) => ({
  resourceSpans: [
    {
      resource: { attributes: [{ key: "service.name", value: { stringValue: "orders" } }] },
      scopeSpans: [{ scope: { name: "x" }, spans: [{ traceId: TRACE, spanId: SPAN, name: "GET /", ...span }] }],
    },
  ],
});

describe("OTLP JSON values", () => {
  it("decodes every AnyValue kind", () => {
    expect(anyValue({ stringValue: "a" })).toBe("a");
    expect(anyValue({ intValue: "42" })).toBe(42);
    expect(anyValue({ intValue: 7 })).toBe(7);
    expect(anyValue({ doubleValue: 1.5 })).toBe(1.5);
    expect(anyValue({ boolValue: false })).toBe(false);
    expect(anyValue({ arrayValue: { values: [{ stringValue: "x" }, { intValue: "1" }] } })).toEqual(["x", 1]);
    expect(anyValue(undefined)).toBeNull();
  });

  it("accepts hex ids and base64 ids, rejects garbage", () => {
    expect(normaliseId(TRACE.toUpperCase(), 16)).toBe(TRACE);
    expect(normaliseId(Buffer.from(TRACE, "hex").toString("base64"), 16)).toBe(TRACE);
    expect(normaliseId("", 8)).toBe("");
    expect(() => normaliseId("nope", 16)).toThrow(OtlpError);
  });

  it("converts nanosecond strings without float loss at ms precision", () => {
    expect(nanosToMs("1795888800775123456")).toBe(1795888800775.123);
    expect(nanosToMs(undefined)).toBe(0);
  });
});

describe("parseTraces", () => {
  it("flattens spans with service, kind, status and events", () => {
    const [s] = parseTraces(
      tracesBody({
        parentSpanId: "",
        kind: 2,
        startTimeUnixNano: "2000000",
        endTimeUnixNano: "5000000",
        status: { code: 2, message: "503" },
        attributes: [{ key: "http.response.status_code", value: { intValue: "503" } }],
        events: [{ name: "exception", timeUnixNano: "3000000", attributes: [] }],
      }),
    );
    expect(s).toMatchObject({
      traceId: TRACE,
      spanId: SPAN,
      parentSpanId: "",
      service: "orders",
      kind: "SERVER",
      startMs: 2,
      endMs: 5,
      statusCode: 2,
      attributes: { "http.response.status_code": 503 },
    });
    expect(s!.events[0]).toMatchObject({ name: "exception", timeMs: 3 });
  });

  it("falls back to unknown_service, as the SDK spec does", () => {
    const body = tracesBody({});
    body.resourceSpans[0]!.resource.attributes = [];
    expect(parseTraces(body)[0]!.service).toBe("unknown_service");
  });

  it("rejects payloads that are not OTLP traces", () => {
    expect(() => parseTraces({ resourceMetrics: [] })).toThrow(OtlpError);
    expect(() => parseTraces(tracesBody({ spanId: "" }))).toThrow(/spanId/);
  });
});

describe("parseMetrics", () => {
  const body = (metric: Record<string, unknown>) => ({
    resourceMetrics: [
      {
        resource: { attributes: [{ key: "service.name", value: { stringValue: "payments" } }] },
        scopeMetrics: [{ metrics: [{ name: "m", ...metric }] }],
      },
    ],
  });

  it("reads histogram points with string counts", () => {
    const { histograms } = parseMetrics(
      body({
        histogram: {
          aggregationTemporality: 2,
          dataPoints: [
            { attributes: [], startTimeUnixNano: "1000000", timeUnixNano: "2000000", count: "3", sum: 0.4, bucketCounts: ["1", "2", "0"], explicitBounds: [0.1, 0.5] },
          ],
        },
      }),
    );
    expect(histograms[0]).toMatchObject({ service: "payments", count: 3, buckets: [1, 2, 0], bounds: [0.1, 0.5], temporality: 2 });
  });

  it("rejects a bucket layout that does not match its bounds", () => {
    expect(() =>
      parseMetrics(body({ histogram: { dataPoints: [{ bucketCounts: ["1", "2"], explicitBounds: [0.1, 0.5] }] } })),
    ).toThrow(/explicitBounds.length \+ 1/);
  });

  it("keeps monotonic sums and ignores gauges and up-down counters", () => {
    expect(parseMetrics(body({ sum: { isMonotonic: true, aggregationTemporality: 1, dataPoints: [{ asInt: "5" }] } })).sums[0]!.value).toBe(5);
    expect(parseMetrics(body({ sum: { isMonotonic: false, dataPoints: [{ asInt: "5" }] } })).sums).toHaveLength(0);
    expect(parseMetrics(body({ gauge: { dataPoints: [{ asDouble: 1 }] } }))).toEqual({ histograms: [], sums: [] });
  });
});
