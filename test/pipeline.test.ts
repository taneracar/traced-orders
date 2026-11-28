// End to end: three services → real OTLP/HTTP exporters → collector → API.
// Synthetic load, seeded faults. Proves the pieces agree with each other, e.g.
// that the metric counts match what the load generator saw.
import { afterEach, describe, expect, it } from "vitest";
import { createCollector } from "../collector/server.ts";
import { close, listen } from "../src/http-kit.ts";
import { silentSink } from "../src/log.ts";
import { runLoad } from "../src/load.ts";
import { startStack, type Stack } from "../src/stack.ts";
import { defaultSlo } from "../collector/store.ts";

let stack: Stack | undefined;
let collector: ReturnType<typeof createCollector> | undefined;

afterEach(async () => {
  await stack?.stop();
  if (collector) {
    await close(collector.server);
    collector.store.close();
  }
  stack = collector = undefined;
});

async function boot(temporality: "cumulative" | "delta", paymentsErrorRate = 0) {
  collector = createCollector({ slo: defaultSlo(60) });
  const otlpUrl = await listen(collector.server);
  stack = await startStack({
    otlpUrl,
    temporality,
    metricIntervalMs: 200,
    paymentsFaults: { errorRate: paymentsErrorRate },
    logSink: silentSink,
  });
  return otlpUrl;
}

const api = async (otlpUrl: string, path: string) => (await fetch(otlpUrl + path)).json();

describe.each(["cumulative", "delta"] as const)("pipeline with %s temporality", (temporality) => {
  it("metric counts match the load generator, outcome counter matches statuses", async () => {
    const otlpUrl = await boot(temporality);
    // Two rounds with a metric export in between, so the cumulative path
    // really subtracts one point from the next.
    const a = await runLoad(stack!.ordersUrl, { requests: 30, concurrency: 4, seed: 1 });
    await stack!.flush();
    const b = await runLoad(stack!.ordersUrl, { requests: 30, concurrency: 4, seed: 2 });
    await stack!.flush();

    const statuses: Record<string, number> = {};
    for (const s of [a.statuses, b.statuses]) for (const [k, v] of Object.entries(s)) statuses[k] = (statuses[k] ?? 0) + v;

    const overview = await api(otlpUrl, "/api/overview?window=600");
    const orders = overview.routes.find((r: any) => r.service === "orders" && r.route === "/orders");
    expect(orders.count).toBe(60);
    expect(statuses["201"]).toBeGreaterThan(40);
    expect(overview.outcomes.placed).toBe(statuses["201"]);
    expect(overview.outcomes.declined ?? 0).toBe(statuses["402"] ?? 0);
    expect(overview.outcomes.invalid ?? 0).toBe(statuses["400"] ?? 0);
    // every placed or declined order reached inventory once
    const reserve = overview.routes.find((r: any) => r.service === "inventory" && r.route === "/reserve");
    expect(reserve.count).toBe(60 - (statuses["400"] ?? 0));
  });
});

describe("pipeline traces", () => {
  it("every request is one whole trace across the services, no orphans", async () => {
    const otlpUrl = await boot("cumulative");
    const { traceIds } = await runLoad(stack!.ordersUrl, { requests: 20, concurrency: 4, seed: 3 });
    await stack!.flush();
    const list = await api(otlpUrl, "/api/traces?limit=200&settleMs=0");
    expect(list).toHaveLength(20);
    expect(new Set(list.map((t: any) => t.traceId))).toEqual(new Set(traceIds));
    for (const t of list) {
      expect(t.orphans).toBe(0);
      expect(t.root).toBe("orders: POST /orders");
    }
    const placed = list.find((t: any) => t.status === 201);
    expect(placed.services).toEqual(["inventory", "orders", "payments"]);
    const detail = await api(otlpUrl, `/api/traces/${placed.traceId}`);
    expect(detail.spans.map((s: any) => `${s.depth}:${s.service}:${s.name}`)).toEqual([
      "0:orders:POST /orders",
      "1:orders:POST /reserve",
      "2:inventory:POST /reserve",
      "1:orders:POST /charge",
      "2:payments:POST /charge",
      "1:orders:INSERT orders",
    ]);
  });

  it("a payments outage shows up as errors, retries, and a paging burn rate", async () => {
    const otlpUrl = await boot("cumulative", 0.6);
    await runLoad(stack!.ordersUrl, { requests: 60, concurrency: 6, seed: 4 });
    await stack!.flush();
    const overview = await api(otlpUrl, "/api/overview?window=60");
    const orders = overview.routes.find((r: any) => r.service === "orders" && r.route === "/orders");
    const charge = overview.routes.find((r: any) => r.service === "payments");
    expect(orders.errors).toBeGreaterThan(5);
    // retries: payments sees more calls than orders made it to payment
    expect(charge.count).toBeGreaterThan(orders.count - (overview.outcomes.invalid ?? 0));
    expect(overview.outcomes.payment_error).toBe(orders.errors);

    const slo = await api(otlpUrl, "/api/slo");
    expect(slo.policies[0].availability.alert).toBe(true);
    const errs = await api(otlpUrl, "/api/traces?errors=1&settleMs=0&limit=200");
    expect(errs.length).toBeGreaterThanOrEqual(orders.errors);
  });
});
