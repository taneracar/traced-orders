// Starts orders + inventory + payments, each with its own telemetry pipeline.
// Used by the dev script, the load generator and the end-to-end tests.
import type { SpanExporter } from "@opentelemetry/sdk-trace";
import { PeriodicExportingMetricReader, type MetricReader } from "@opentelemetry/sdk-metrics";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import { AggregationTemporalityPreference, OTLPMetricExporter } from "@opentelemetry/exporter-metrics-otlp-http";
import { createTelemetry, type Telemetry } from "./telemetry.ts";
import { createFaults, type FaultConfig, type Faults } from "./faults.ts";
import { close, listen } from "./http-kit.ts";
import { inventoryService, ordersService, paymentsService } from "./services.ts";
import type { LogSink } from "./log.ts";

export type ServiceName = "orders" | "inventory" | "payments";

export interface StackOptions {
  /** OTLP/HTTP base URL, e.g. http://127.0.0.1:4318. */
  otlpUrl?: string;
  /** Or bring your own exporter/reader per service (tests use in-memory ones). */
  exporters?: (service: ServiceName) => { spanExporter: SpanExporter; metricReader?: MetricReader; batch?: boolean };
  /** "cumulative" is the SDK default; the collector handles both. */
  temporality?: "cumulative" | "delta";
  metricIntervalMs?: number;
  inventoryFaults?: FaultConfig;
  paymentsFaults?: FaultConfig;
  /** Replace the seeded fault generators entirely (tests script exact sequences). */
  faultOverrides?: { inventory?: Faults; payments?: Faults };
  ordersPort?: number;
  timeoutMs?: number;
  stock?: Record<string, number>;
  logSink?: LogSink;
}

export interface Stack {
  ordersUrl: string;
  inventoryUrl: string;
  paymentsUrl: string;
  faults: { inventory: Faults; payments: Faults };
  telemetry: Record<ServiceName, Telemetry>;
  inventory: ReturnType<typeof inventoryService>;
  payments: ReturnType<typeof paymentsService>;
  flush(): Promise<void>;
  stop(): Promise<void>;
}

export async function startStack(opts: StackOptions): Promise<Stack> {
  const make = (service: ServiceName): Telemetry => {
    if (opts.exporters) return createTelemetry({ serviceName: service, ...opts.exporters(service) });
    if (!opts.otlpUrl) throw new Error("otlpUrl or exporters is required");
    return createTelemetry({
      serviceName: service,
      spanExporter: new OTLPTraceExporter({ url: `${opts.otlpUrl}/v1/traces` }),
      metricReader: new PeriodicExportingMetricReader({
        exporter: new OTLPMetricExporter({
          url: `${opts.otlpUrl}/v1/metrics`,
          temporalityPreference:
            opts.temporality === "delta"
              ? AggregationTemporalityPreference.DELTA
              : AggregationTemporalityPreference.CUMULATIVE,
        }),
        exportIntervalMillis: opts.metricIntervalMs ?? 2000,
      }),
    });
  };
  const telemetry = { orders: make("orders"), inventory: make("inventory"), payments: make("payments") };
  const faults = {
    inventory: opts.faultOverrides?.inventory ?? createFaults({ seed: 11, ...opts.inventoryFaults }),
    payments: opts.faultOverrides?.payments ?? createFaults({ seed: 23, ...opts.paymentsFaults }),
  };

  const inventory = inventoryService(telemetry.inventory, { faults: faults.inventory, stock: opts.stock, logSink: opts.logSink });
  const payments = paymentsService(telemetry.payments, { faults: faults.payments, logSink: opts.logSink });
  const inventoryUrl = await listen(inventory.server);
  const paymentsUrl = await listen(payments.server);
  const orders = ordersService(telemetry.orders, { inventoryUrl, paymentsUrl, timeoutMs: opts.timeoutMs, logSink: opts.logSink });
  const ordersUrl = await listen(orders.server, opts.ordersPort ?? 0);

  const all = Object.values(telemetry);
  return {
    ordersUrl,
    inventoryUrl,
    paymentsUrl,
    faults,
    telemetry,
    inventory,
    payments,
    flush: async () => {
      await Promise.all(all.map((t) => t.flush()));
    },
    stop: async () => {
      await Promise.all([close(orders.server), close(inventory.server), close(payments.server)]);
      await Promise.all(all.map((t) => t.shutdown()));
    },
  };
}
