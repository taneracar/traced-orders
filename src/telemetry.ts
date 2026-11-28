// OpenTelemetry wiring for one service process.
//
// SDK 3.x has no NodeTracerProvider any more, so the pieces a Node app needs
// are registered by hand: AsyncLocalStorage context manager (so the active
// span follows async/await), W3C trace-context propagator, tracer provider,
// meter provider.
import {
  context,
  metrics,
  propagation,
  trace,
  type HrTime,
  type Meter,
  type Tracer,
} from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { millisToHrTime, W3CTraceContextPropagator } from "@opentelemetry/core";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from "@opentelemetry/sdk-trace";
import {
  AggregationType,
  MeterProvider,
  type MetricReader,
} from "@opentelemetry/sdk-metrics";

// Bucket boundaries recommended by the HTTP semantic conventions (seconds).
export const HTTP_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.075, 0.1, 0.25, 0.5, 0.75, 1, 2.5, 5, 7.5, 10,
];

/**
 * High-resolution wall-clock time. The SDK stamps a span's start with
 * Date.now(), which is whole milliseconds: two sibling spans started within
 * the same millisecond tie, and the waterfall can show them in the wrong
 * order (a test caught /charge sorted before /reserve). And when a start time
 * is passed in, the SDK takes the end time from Date.now() as well. So every
 * span here gets both start and end from this function.
 */
export function hrNow(): HrTime {
  return millisToHrTime(performance.timeOrigin + performance.now());
}

let globalsInstalled = false;

/** Context manager and propagator are process-wide; install them once. */
export function installGlobals(): void {
  if (globalsInstalled) return;
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  globalsInstalled = true;
}

export interface TelemetryOptions {
  serviceName: string;
  serviceVersion?: string;
  spanExporter: SpanExporter;
  metricReader?: MetricReader;
  /** Tests use the simple processor so spans are exported synchronously. */
  batch?: boolean;
}

export interface Telemetry {
  tracer: Tracer;
  meter: Meter;
  tracerProvider: TracerProvider;
  meterProvider: MeterProvider;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Providers are created per service and passed around explicitly instead of
 * being registered as globals, so three services can live in one process
 * (dev script, tests) and each still reports its own service.name.
 */
export function createTelemetry(opts: TelemetryOptions): Telemetry {
  installGlobals();
  const resource = resourceFromAttributes({
    "service.name": opts.serviceName,
    "service.version": opts.serviceVersion ?? "1.0.0",
    "deployment.environment.name": process.env.DEPLOY_ENV ?? "local",
  });
  const processor =
    opts.batch === false
      ? new SimpleSpanProcessor({ exporter: opts.spanExporter })
      : new BatchSpanProcessor({ exporter: opts.spanExporter, scheduledDelayMillis: 500 });
  const tracerProvider = new TracerProvider({ resource, spanProcessors: [processor] });
  const meterProvider = new MeterProvider({
    resource,
    readers: opts.metricReader ? [opts.metricReader] : [],
    views: [
      {
        instrumentName: "http.*.request.duration",
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: HTTP_DURATION_BUCKETS },
        },
      },
    ],
  });
  return {
    tracer: tracerProvider.getTracer("traced-orders", "1.0.0"),
    meter: meterProvider.getMeter("traced-orders", "1.0.0"),
    tracerProvider,
    meterProvider,
    async flush() {
      await Promise.all([tracerProvider.forceFlush(), meterProvider.forceFlush()]);
    },
    async shutdown() {
      await Promise.all([tracerProvider.shutdown(), meterProvider.shutdown()]);
    },
  };
}

/** For code that only has the global API (e.g. the logger). */
export const activeSpanContext = () => trace.getActiveSpan()?.spanContext();
export { metrics };
