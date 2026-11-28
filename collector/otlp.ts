// Parse the OTLP/HTTP JSON encoding (what @opentelemetry/exporter-*-otlp-http
// sends) into flat rows. Only the parts the dashboard needs: spans, histogram
// and monotonic-sum data points. Unknown fields are ignored, as the spec asks.
//
// JSON encoding quirks handled here (OTLP spec, "JSON Protobuf Encoding"):
//  - 64-bit integers (times, counts, intValue) arrive as strings or numbers;
//  - traceId/spanId are hex strings, but some SDKs send base64 bytes;
//  - enums (kind, status code, temporality) are integers.

export type AttrValue = string | number | boolean | AttrValue[] | null;
export type Attrs = Record<string, AttrValue>;

interface AnyValue {
  stringValue?: string;
  boolValue?: boolean;
  intValue?: string | number;
  doubleValue?: number;
  arrayValue?: { values?: AnyValue[] };
  kvlistValue?: { values?: KeyValue[] };
  bytesValue?: string;
}
interface KeyValue {
  key: string;
  value?: AnyValue;
}

export function anyValue(v: AnyValue | undefined): AttrValue {
  if (!v) return null;
  if (v.stringValue !== undefined) return v.stringValue;
  if (v.boolValue !== undefined) return v.boolValue;
  if (v.intValue !== undefined) return Number(v.intValue);
  if (v.doubleValue !== undefined) return Number(v.doubleValue);
  if (v.arrayValue) return (v.arrayValue.values ?? []).map(anyValue);
  if (v.kvlistValue) return JSON.stringify(attrs(v.kvlistValue.values));
  if (v.bytesValue !== undefined) return v.bytesValue;
  return null;
}

export function attrs(list: KeyValue[] | undefined): Attrs {
  const out: Attrs = {};
  for (const kv of list ?? []) out[kv.key] = anyValue(kv.value);
  return out;
}

const HEX_ID = /^[0-9a-f]+$/i;

/** Normalise an id to lowercase hex; accepts hex or base64 of the raw bytes. */
export function normaliseId(id: string | undefined, bytes: 8 | 16): string {
  if (!id) return "";
  if (id.length === bytes * 2 && HEX_ID.test(id)) return id.toLowerCase();
  const buf = Buffer.from(id, "base64");
  if (buf.length === bytes) return buf.toString("hex");
  throw new OtlpError(`invalid ${bytes === 16 ? "traceId" : "spanId"}: ${id.slice(0, 40)}`);
}

/** Nanoseconds (string or number) → milliseconds as a float, without losing ms precision. */
export function nanosToMs(n: string | number | undefined): number {
  if (n === undefined || n === "") return 0;
  return Number(BigInt(n) / 1000n) / 1000;
}

export class OtlpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OtlpError";
  }
}

export const SPAN_KIND = ["UNSPECIFIED", "INTERNAL", "SERVER", "CLIENT", "PRODUCER", "CONSUMER"] as const;

export interface SpanRow {
  traceId: string;
  spanId: string;
  parentSpanId: string;
  service: string;
  name: string;
  kind: string;
  startMs: number;
  endMs: number;
  /** 0 unset, 1 ok, 2 error */
  statusCode: number;
  statusMessage: string;
  attributes: Attrs;
  events: { name: string; timeMs: number; attributes: Attrs }[];
}

export function parseTraces(body: any): SpanRow[] {
  if (!body || typeof body !== "object" || !Array.isArray(body.resourceSpans)) {
    throw new OtlpError("expected { resourceSpans: [...] }");
  }
  const rows: SpanRow[] = [];
  for (const rs of body.resourceSpans) {
    const res = attrs(rs.resource?.attributes);
    const service = String(res["service.name"] ?? "unknown_service");
    for (const ss of rs.scopeSpans ?? []) {
      for (const s of ss.spans ?? []) {
        const traceId = normaliseId(s.traceId, 16);
        const spanId = normaliseId(s.spanId, 8);
        if (!traceId || !spanId) throw new OtlpError("span without traceId/spanId");
        rows.push({
          traceId,
          spanId,
          parentSpanId: normaliseId(s.parentSpanId, 8),
          service,
          name: String(s.name ?? ""),
          kind: SPAN_KIND[Number(s.kind ?? 0)] ?? "UNSPECIFIED",
          startMs: nanosToMs(s.startTimeUnixNano),
          endMs: nanosToMs(s.endTimeUnixNano),
          statusCode: Number(s.status?.code ?? 0),
          statusMessage: String(s.status?.message ?? ""),
          attributes: attrs(s.attributes),
          events: (s.events ?? []).map((e: any) => ({
            name: String(e.name ?? ""),
            timeMs: nanosToMs(e.timeUnixNano),
            attributes: attrs(e.attributes),
          })),
        });
      }
    }
  }
  return rows;
}

export const TEMPORALITY = { UNSPECIFIED: 0, DELTA: 1, CUMULATIVE: 2 } as const;

export interface HistogramPoint {
  service: string;
  metric: string;
  attributes: Attrs;
  temporality: number;
  startMs: number;
  timeMs: number;
  count: number;
  sum: number;
  bounds: number[];
  buckets: number[];
}

export interface SumPoint {
  service: string;
  metric: string;
  attributes: Attrs;
  temporality: number;
  startMs: number;
  timeMs: number;
  value: number;
}

export function parseMetrics(body: any): { histograms: HistogramPoint[]; sums: SumPoint[] } {
  if (!body || typeof body !== "object" || !Array.isArray(body.resourceMetrics)) {
    throw new OtlpError("expected { resourceMetrics: [...] }");
  }
  const histograms: HistogramPoint[] = [];
  const sums: SumPoint[] = [];
  for (const rm of body.resourceMetrics) {
    const service = String(attrs(rm.resource?.attributes)["service.name"] ?? "unknown_service");
    for (const sm of rm.scopeMetrics ?? []) {
      for (const m of sm.metrics ?? []) {
        if (m.histogram) {
          const temporality = Number(m.histogram.aggregationTemporality ?? 0);
          for (const dp of m.histogram.dataPoints ?? []) {
            const bounds = (dp.explicitBounds ?? []).map(Number);
            const buckets = (dp.bucketCounts ?? []).map(Number);
            if (buckets.length && buckets.length !== bounds.length + 1) {
              throw new OtlpError(`${m.name}: bucketCounts must have explicitBounds.length + 1 entries`);
            }
            histograms.push({
              service,
              metric: m.name,
              attributes: attrs(dp.attributes),
              temporality,
              startMs: nanosToMs(dp.startTimeUnixNano),
              timeMs: nanosToMs(dp.timeUnixNano),
              count: Number(dp.count ?? 0),
              sum: Number(dp.sum ?? 0),
              bounds,
              buckets,
            });
          }
        } else if (m.sum && m.sum.isMonotonic) {
          const temporality = Number(m.sum.aggregationTemporality ?? 0);
          for (const dp of m.sum.dataPoints ?? []) {
            sums.push({
              service,
              metric: m.name,
              attributes: attrs(dp.attributes),
              temporality,
              startMs: nanosToMs(dp.startTimeUnixNano),
              timeMs: nanosToMs(dp.timeUnixNano),
              value: Number(dp.asInt ?? dp.asDouble ?? 0),
            });
          }
        }
        // Gauges, non-monotonic sums, exponential histograms: not used by the dashboard.
      }
    }
  }
  return { histograms, sums };
}
