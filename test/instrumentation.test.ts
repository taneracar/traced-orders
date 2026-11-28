// Checks the spans, metrics and logs the services emit, using the SDK's
// in-memory exporters (no collector involved).
import { afterEach, describe, expect, it } from "vitest";
import { SpanKind, SpanStatusCode } from "@opentelemetry/api";
import { InMemorySpanExporter, type ReadableSpan } from "@opentelemetry/sdk-trace";
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  PeriodicExportingMetricReader,
  type HistogramMetricData,
  type SumMetricData,
} from "@opentelemetry/sdk-metrics";
import { startStack, type ServiceName, type Stack, type StackOptions } from "../src/stack.ts";
import { scriptedFaults } from "../src/faults.ts";
import { HTTP_DURATION_BUCKETS } from "../src/telemetry.ts";
import { createServer, listen, close } from "../src/http-kit.ts";
import { createTelemetry } from "../src/telemetry.ts";

let stack: Stack | undefined;
let spans: Record<ServiceName, InMemorySpanExporter>;
let metrics: Record<ServiceName, InMemoryMetricExporter>;
let logs: string[];

async function boot(opts: Partial<StackOptions> = {}) {
  spans = { orders: new InMemorySpanExporter(), inventory: new InMemorySpanExporter(), payments: new InMemorySpanExporter() };
  metrics = {
    orders: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    inventory: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
    payments: new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE),
  };
  logs = [];
  stack = await startStack({
    exporters: (s) => ({
      spanExporter: spans[s],
      metricReader: new PeriodicExportingMetricReader({ exporter: metrics[s], exportIntervalMillis: 60_000 }),
      batch: false,
    }),
    logSink: (l) => logs.push(l),
    ...opts,
  });
  return stack;
}

afterEach(async () => {
  await stack?.stop();
  stack = undefined;
});

const order = (body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${stack!.ordersUrl}/orders`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });

const all = (): (ReadableSpan & { service: string })[] =>
  (Object.keys(spans) as ServiceName[]).flatMap((s) => spans[s].getFinishedSpans().map((sp) => Object.assign(sp, { service: s })));
const byName = (name: string) => all().filter((s) => s.name === name);
const one = (name: string, kind?: SpanKind) => {
  const found = byName(name).filter((s) => kind === undefined || s.kind === kind);
  expect(found, `expected exactly one span named ${name}`).toHaveLength(1);
  return found[0]!;
};
const parentOf = (s: ReadableSpan) => s.parentSpanContext?.spanId;

describe("a successful order", () => {
  it("is one trace across three services, linked parent → child", async () => {
    await boot();
    const res = await order({ sku: "sku-tee", qty: 2, cardToken: "tok_ok" });
    expect(res.status).toBe(201);
    const traceId = res.headers.get("x-trace-id");

    const server = one("POST /orders");
    const reserveClient = one("POST /reserve", SpanKind.CLIENT);
    const chargeClient = one("POST /charge", SpanKind.CLIENT);
    const insert = one("INSERT orders");
    const reserveServer = one("POST /reserve", SpanKind.SERVER);

    expect(new Set(all().map((s) => s.spanContext().traceId))).toEqual(new Set([traceId]));
    expect(server.kind).toBe(SpanKind.SERVER);
    expect(parentOf(server)).toBeUndefined();
    expect(parentOf(reserveClient)).toBe(server.spanContext().spanId);
    expect(parentOf(chargeClient)).toBe(server.spanContext().spanId);
    expect(parentOf(insert)).toBe(server.spanContext().spanId);
    // the inventory SERVER span hangs under the orders CLIENT span: that is the propagation
    expect(parentOf(reserveServer)).toBe(reserveClient.spanContext().spanId);
    expect(all().map((s) => s.service).sort()).toEqual(["inventory", "orders", "orders", "orders", "orders", "payments"]);
  });

  it("stamps spans with sub-millisecond start times, so siblings keep their order", async () => {
    await boot();
    for (let i = 0; i < 5; i++) await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    const ns = (t: [number, number]) => BigInt(t[0]) * 1_000_000_000n + BigInt(t[1]);
    const starts = all().map((sp) => ns(sp.startTime as [number, number]));
    // Date.now() would leave every start on a whole millisecond
    expect(starts.filter((t) => t % 1_000_000n !== 0n).length).toBeGreaterThan(starts.length / 2);
    const reserves = byName("POST /reserve").filter((sp) => sp.kind === SpanKind.CLIENT);
    const charges = byName("POST /charge").filter((sp) => sp.kind === SpanKind.CLIENT);
    for (const r of reserves) {
      const c = charges.find((x) => x.spanContext().traceId === r.spanContext().traceId)!;
      expect(ns(c.startTime as [number, number])).toBeGreaterThan(ns(r.endTime as [number, number]));
    }
  });

  it("carries the HTTP and DB semantic-convention attributes", async () => {
    await boot();
    await order({ sku: "sku-tee", qty: 2, cardToken: "tok_ok" });
    expect(one("POST /orders").attributes).toMatchObject({
      "http.request.method": "POST",
      "http.route": "/orders",
      "url.path": "/orders",
      "http.response.status_code": 201,
      "app.order.amount_cents": 4800,
    });
    expect(one("POST /orders").status.code).toBe(SpanStatusCode.UNSET);
    const client = byName("POST /reserve").find((s) => s.kind === SpanKind.CLIENT)!;
    expect(client.attributes).toMatchObject({ "server.address": "127.0.0.1", "url.template": "/reserve", "http.response.status_code": 200 });
    expect(one("INSERT orders").attributes).toMatchObject({ "db.system.name": "sqlite", "db.operation.name": "INSERT" });
  });

  it("joins a trace started by the caller (incoming traceparent)", async () => {
    await boot();
    const caller = "4bf92f3577b34da6a3ce929d0e0e4736";
    await order({ sku: "sku-mug", qty: 1, cardToken: "tok_ok" }, { traceparent: `00-${caller}-00f067aa0ba902b7-01` });
    const server = one("POST /orders");
    expect(server.spanContext().traceId).toBe(caller);
    expect(parentOf(server)).toBe("00f067aa0ba902b7");
  });
});

describe("failures", () => {
  it("a declined card is a 4xx: server span not an error, client span is, stock is given back", async () => {
    await boot({ stock: { "sku-tee": 5, "sku-mug": 5, "sku-rare": 1 } });
    const res = await order({ sku: "sku-mug", qty: 2, cardToken: "tok_declined" });
    expect(res.status).toBe(402);
    const server = one("POST /orders");
    expect(server.status.code).toBe(SpanStatusCode.UNSET);
    expect(server.events.map((e) => e.name)).toContain("compensation.release_reservation");
    expect(byName("POST /charge").find((s) => s.kind === SpanKind.CLIENT)!.status.code).toBe(SpanStatusCode.ERROR);
    expect(byName("POST /release").length).toBe(2); // client + server
    expect(stack!.inventory.stockOf("sku-mug")).toBe(5);
    expect(stack!.inventory.openReservations()).toBe(0);
  });

  it("retries one 503 from payments, with resend_count on the second attempt", async () => {
    await boot({ faultOverrides: { payments: scriptedFaults([{ fail: true }]) } });
    const res = await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    expect(res.status).toBe(201);
    const attempts = byName("POST /charge").filter((s) => s.kind === SpanKind.CLIENT);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]!.attributes["http.request.resend_count"]).toBeUndefined();
    expect(attempts[0]!.attributes["error.type"]).toBe("503");
    expect(attempts[1]!.attributes["http.request.resend_count"]).toBe(1);
  });

  it("gives up after the retry: 502, server span error, reservation released", async () => {
    await boot({ faultOverrides: { payments: scriptedFaults([{ fail: true }, { fail: true }]) } });
    const res = await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    expect(res.status).toBe(502);
    const server = one("POST /orders");
    expect(server.status.code).toBe(SpanStatusCode.ERROR);
    expect(server.attributes["error.type"]).toBe("502");
    expect(stack!.inventory.openReservations()).toBe(0);
  });

  it("a slow downstream becomes a timeout span and a 504", async () => {
    await boot({ timeoutMs: 50, faultOverrides: { inventory: scriptedFaults([{ delayMs: 300 }]) } });
    const res = await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    expect(res.status).toBe(504);
    const client = byName("POST /reserve").find((s) => s.kind === SpanKind.CLIENT)!;
    expect(client.attributes["error.type"]).toBe("timeout");
    expect(client.events.some((e) => e.name === "exception")).toBe(true);
  });

  it("unknown routes get a low-cardinality span name and no http.route", async () => {
    await boot();
    await fetch(`${stack!.ordersUrl}/orders/abc/../../etc`);
    await fetch(`${stack!.ordersUrl}/nope/123`);
    const unmatched = all().filter((s) => s.name === "GET");
    expect(unmatched).toHaveLength(2);
    unmatched.forEach((s) => expect(s.attributes["http.route"]).toBeUndefined());
  });

  it("an unhandled exception is recorded on the span and returns 500 without details", async () => {
    const exporter = new InMemorySpanExporter();
    const tel = createTelemetry({ serviceName: "boom", spanExporter: exporter, batch: false });
    const server = createServer({
      telemetry: tel,
      serviceName: "boom",
      logSink: () => {},
      routes: [{ method: "GET", route: "/boom", handler: () => { throw new TypeError("secret detail"); } }],
    });
    const url = await listen(server);
    const res = await fetch(`${url}/boom`);
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain("secret");
    const [span] = exporter.getFinishedSpans();
    expect(span!.status.code).toBe(SpanStatusCode.ERROR);
    expect(span!.attributes["error.type"]).toBe("TypeError");
    expect(span!.events[0]!.name).toBe("exception");
    await close(server);
    await tel.shutdown();
  });

  it("405 lists the allowed methods", async () => {
    await boot();
    const res = await fetch(`${stack!.ordersUrl}/orders`, { method: "DELETE" });
    expect(res.status).toBe(405);
    expect(res.headers.get("allow")).toBe("POST");
  });
});

describe("metrics", () => {
  async function collect(service: ServiceName) {
    await stack!.telemetry[service].meterProvider.forceFlush();
    return metrics[service].getMetrics().at(-1)!.scopeMetrics.flatMap((s) => s.metrics);
  }

  it("records http.server.request.duration in seconds with the semconv buckets", async () => {
    // the first order waits 120 ms in inventory, so its duration is known to be > 0.12 s
    await boot({ faultOverrides: { inventory: scriptedFaults([{ delayMs: 120 }]) } });
    await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    await order({ sku: "sku-tee", qty: 1, cardToken: "tok_declined" });
    await order({ sku: "bad", qty: 1, cardToken: "tok_ok" });
    const h = (await collect("orders")).find((m) => m.descriptor.name === "http.server.request.duration") as HistogramMetricData;
    expect(h.descriptor.unit).toBe("s");
    const statuses = h.dataPoints.map((d) => d.attributes["http.response.status_code"]).sort();
    expect(statuses).toEqual([201, 400, 402]);
    for (const d of h.dataPoints) {
      expect(d.value.buckets.boundaries).toEqual(HTTP_DURATION_BUCKETS);
      expect(d.attributes["http.route"]).toBe("/orders");
    }
    const slow = h.dataPoints.find((d) => d.attributes["http.response.status_code"] === 201)!;
    expect(slow.value.sum!).toBeGreaterThan(0.12);
    expect(slow.value.sum!).toBeLessThan(2); // seconds, not milliseconds
  });

  it("counts order outcomes", async () => {
    await boot();
    await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    await order({ sku: "sku-tee", qty: 1, cardToken: "tok_declined" });
    const c = (await collect("orders")).find((m) => m.descriptor.name === "app.orders.outcome") as SumMetricData;
    const got = Object.fromEntries(c.dataPoints.map((d) => [d.attributes["app.order.outcome"], d.value]));
    expect(got).toEqual({ placed: 2, declined: 1 });
  });

  it("records client durations with error.type on failures", async () => {
    await boot({ faultOverrides: { payments: scriptedFaults([{ fail: true }]) } });
    await order({ sku: "sku-tee", qty: 1, cardToken: "tok_ok" });
    const h = (await collect("orders")).find((m) => m.descriptor.name === "http.client.request.duration") as HistogramMetricData;
    const charge = h.dataPoints.filter((d) => d.attributes["url.template"] === "/charge");
    expect(charge.map((d) => d.attributes["error.type"] ?? "ok").sort()).toEqual(["503", "ok"]);
  });
});

describe("logs", () => {
  it("carry the trace and span id of the request, and redact card tokens", async () => {
    await boot();
    const res = await order({ sku: "sku-tee", qty: 1, cardToken: "tok_declined" });
    const traceId = res.headers.get("x-trace-id");
    const lines = logs.map((l) => JSON.parse(l));
    const declined = lines.find((l) => l.msg === "card declined");
    expect(declined).toMatchObject({ service: "payments", trace_id: traceId, cardToken: "[redacted]" });
    const paymentsServer = byName("POST /charge").find((s) => s.kind === SpanKind.SERVER)!;
    expect(declined.span_id).toBe(paymentsServer.spanContext().spanId);
    expect(logs.join("\n")).not.toContain("tok_declined");
  });
});
