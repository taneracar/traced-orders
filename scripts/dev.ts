// Local demo: collector + dashboard on :4318, the three services, and a
// steady stream of synthetic orders. Every 90 s payments goes through a 30 s
// "incident" (35% 503s plus slow responses) so the SLO panel has something to
// show. All of it is synthetic.
import { createCollector } from "../collector/server.ts";
import { listen } from "../src/http-kit.ts";
import { silentSink } from "../src/log.ts";
import { runLoad } from "../src/load.ts";
import { startStack } from "../src/stack.ts";

const port = Number(process.env.PORT ?? 4318);
process.env.SLO_WINDOW_SCALE ??= "60"; // 1h/5m → 1m/5s so burn shows up in a demo
const { server } = createCollector();
const collectorUrl = await listen(server, port);

const stack = await startStack({
  otlpUrl: collectorUrl,
  metricIntervalMs: 2000,
  inventoryFaults: { baseMs: [2, 12], slowRate: 0.02, slowMs: 150 },
  paymentsFaults: { baseMs: [20, 60], slowRate: 0.03, slowMs: 400, errorRate: 0.005 },
  logSink: process.env.LOGS ? undefined : silentSink,
});

console.log(`dashboard  ${collectorUrl}`);
console.log(`orders     ${stack.ordersUrl}  (POST /orders)`);

let stopping = false;
const started = Date.now();
let seed = 1;
(async () => {
  while (!stopping) {
    const t = ((Date.now() - started) / 1000) % 90;
    const incident = t >= 60;
    stack.faults.payments.set(incident ? { errorRate: 0.35, slowRate: 0.25 } : { errorRate: 0.005, slowRate: 0.03 });
    await runLoad(stack.ordersUrl, { requests: 6, concurrency: 3, seed: seed++ });
    await new Promise((r) => setTimeout(r, 250));
  }
})();

const shutdown = async () => {
  stopping = true;
  await stack.stop();
  server.close();
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
