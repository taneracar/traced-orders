// Synthetic traffic for the demo and the end-to-end tests. Seeded, so a run is
// repeatable. Nothing here is real customer traffic.
import { mulberry32 } from "./faults.ts";

export interface LoadOptions {
  requests: number;
  concurrency?: number;
  seed?: number;
  /** Share of requests with a card that payments declines. */
  declineRate?: number;
  /** Share of malformed requests. */
  invalidRate?: number;
}

export interface LoadResult {
  statuses: Record<number, number>;
  traceIds: string[];
}

export async function runLoad(ordersUrl: string, opts: LoadOptions): Promise<LoadResult> {
  const rand = mulberry32(opts.seed ?? 7);
  const plan = Array.from({ length: opts.requests }, () => {
    const r = rand();
    if (r < (opts.invalidRate ?? 0.03)) return { sku: "sku-nope", qty: 1, cardToken: "tok_ok" };
    if (r < (opts.invalidRate ?? 0.03) + (opts.declineRate ?? 0.04)) return { sku: "sku-mug", qty: 1, cardToken: "tok_declined" };
    return { sku: rand() < 0.6 ? "sku-tee" : "sku-mug", qty: 1 + Math.floor(rand() * 3), cardToken: "tok_ok" };
  });
  const statuses: Record<number, number> = {};
  const traceIds: string[] = [];
  let next = 0;
  const worker = async () => {
    while (next < plan.length) {
      const body = plan[next++]!;
      try {
        const res = await fetch(`${ordersUrl}/orders`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        await res.arrayBuffer();
        statuses[res.status] = (statuses[res.status] ?? 0) + 1;
        const t = res.headers.get("x-trace-id");
        if (t) traceIds.push(t);
      } catch {
        statuses[0] = (statuses[0] ?? 0) + 1;
      }
    }
  };
  await Promise.all(Array.from({ length: opts.concurrency ?? 8 }, worker));
  return { statuses, traceIds };
}
