// JSON-lines logger that stamps every line with the active trace and span id,
// so a log line found in a search leads straight to its trace (and back).
import { trace } from "@opentelemetry/api";

export type Level = "debug" | "info" | "warn" | "error";
export type LogSink = (line: string) => void;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

// Fields that must never reach a log line, whatever a handler passes in.
const REDACT = new Set(["cardToken", "card_token", "authorization", "password"]);

export function createLogger(service: string, sink: LogSink = (l) => process.stdout.write(l + "\n")): Logger {
  const write = (level: Level, msg: string, fields: Record<string, unknown> = {}) => {
    const sc = trace.getActiveSpan()?.spanContext();
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(fields)) clean[k] = REDACT.has(k) ? "[redacted]" : v;
    sink(
      JSON.stringify({
        ts: new Date().toISOString(),
        level,
        service,
        msg,
        ...(sc ? { trace_id: sc.traceId, span_id: sc.spanId } : {}),
        ...clean,
      }),
    );
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}

export const silentSink: LogSink = () => {};
