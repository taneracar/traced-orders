// Just the collector + dashboard, for pointing your own OTLP/HTTP JSON exporter at.
import { createCollector } from "../collector/server.ts";
import { listen } from "../src/http-kit.ts";
import { TelemetryStore } from "../collector/store.ts";

const port = Number(process.env.PORT ?? 4318);
const { server } = createCollector({ store: new TelemetryStore({ path: process.env.DB_PATH }) });
console.log(`collector + dashboard on ${await listen(server, port)}`);
