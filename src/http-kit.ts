// A small HTTP toolkit with hand-written OpenTelemetry instrumentation.
//
// Why by hand and not @opentelemetry/auto-instrumentations-node: with ESM the
// auto instrumentation needs a loader hook (--import) and patches node:http
// for every service in the process. Here the spans and metrics are explicit,
// follow the stable HTTP semantic conventions, and each service reports
// through its own providers. The cost: anything not wrapped here (a third-party
// SDK making its own requests) is not traced.
import http from "node:http";
import {
  context,
  propagation,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Histogram,
  type Span,
} from "@opentelemetry/api";
import { hrNow, type Telemetry } from "./telemetry.ts";
import { createLogger, type Logger, type LogSink } from "./log.ts";

export interface Request {
  method: string;
  path: string;
  params: Record<string, string>;
  headers: http.IncomingHttpHeaders;
  body: unknown;
  log: Logger;
}

export interface Response {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export type Handler = (req: Request) => Promise<Response> | Response;

export interface Route {
  method: string;
  /** e.g. "/orders/:id"; also used as the http.route attribute. */
  route: string;
  handler: Handler;
}

const MAX_BODY = 64 * 1024;

export class HttpError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string, message?: string) {
    super(message ?? code);
    this.name = "HttpError";
    this.status = status;
    this.code = code;
  }
}

export function matchRoute(
  routes: Route[],
  method: string,
  path: string,
): { route: Route; params: Record<string, string> } | { allowed: string[] } | null {
  const parts = path.split("/").filter(Boolean);
  const allowed: string[] = [];
  for (const route of routes) {
    const rparts = route.route.split("/").filter(Boolean);
    if (rparts.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < rparts.length; i++) {
      const r = rparts[i]!;
      const p = parts[i]!;
      if (r.startsWith(":")) params[r.slice(1)] = decodeURIComponent(p);
      else if (r !== p) {
        ok = false;
        break;
      }
    }
    if (!ok) continue;
    if (route.method === method) return { route, params };
    allowed.push(route.method);
  }
  return allowed.length ? { allowed } : null;
}

async function readBody(req: http.IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, "payload_too_large");
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid_json");
  }
}

export interface ServerOptions {
  telemetry: Telemetry;
  serviceName: string;
  routes: Route[];
  logSink?: LogSink;
}

/**
 * One SERVER span per request, named "{method} {http.route}", with the
 * incoming traceparent as parent. 5xx marks the span as an error; 4xx does not
 * (on the server side a 4xx is the client's mistake, per the conventions).
 */
export function createServer(opts: ServerOptions): http.Server {
  const { telemetry, routes } = opts;
  const duration = telemetry.meter.createHistogram("http.server.request.duration", {
    unit: "s",
    description: "Duration of inbound HTTP requests",
  });
  const log = createLogger(opts.serviceName, opts.logSink);

  return http.createServer((req, res) => {
    const start = performance.now();
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", "http://localhost");
    const parent = propagation.extract(context.active(), req.headers);
    const match = matchRoute(routes, method, url.pathname);
    const routeName = match && "route" in match ? match.route.route : undefined;

    const span = telemetry.tracer.startSpan(
      routeName ? `${method} ${routeName}` : method,
      {
        kind: SpanKind.SERVER,
        startTime: hrNow(),
        attributes: {
          "http.request.method": method,
          "url.path": url.pathname,
          "url.scheme": "http",
          ...(routeName ? { "http.route": routeName } : {}),
          ...(req.headers["user-agent"] ? { "user_agent.original": req.headers["user-agent"] } : {}),
        },
      },
      parent,
    );

    context.with(trace.setSpan(parent, span), async () => {
      let out: Response;
      let errorType: string | undefined;
      try {
        if (!match) throw new HttpError(404, "not_found");
        if (!("route" in match)) {
          out = { status: 405, body: { error: "method_not_allowed" }, headers: { allow: match.allowed.join(", ") } };
        } else {
          const body = method === "GET" || method === "HEAD" ? undefined : await readBody(req);
          out = await match.route.handler({
            method,
            path: url.pathname,
            params: match.params,
            headers: req.headers,
            body,
            log,
          });
        }
      } catch (err) {
        if (err instanceof HttpError) {
          out = { status: err.status, body: { error: err.code, message: err.message } };
        } else {
          const e = err instanceof Error ? err : new Error(String(err));
          span.recordException(e, hrNow());
          errorType = e.name || "Error";
          log.error("unhandled error", { error: e.message });
          out = { status: 500, body: { error: "internal_error" } };
        }
      }

      if (out.status >= 500) {
        errorType ??= String(out.status);
        span.setStatus({ code: SpanStatusCode.ERROR, message: errorType });
      }
      span.setAttribute("http.response.status_code", out.status);
      if (errorType) span.setAttribute("error.type", errorType);

      const attrs: Attributes = {
        "http.request.method": method,
        "http.response.status_code": out.status,
        "url.scheme": "http",
        ...(routeName ? { "http.route": routeName } : {}),
        ...(errorType ? { "error.type": errorType } : {}),
      };
      duration.record((performance.now() - start) / 1000, attrs);

      const payload = out.body === undefined ? "" : JSON.stringify(out.body);
      res.writeHead(out.status, {
        ...(payload ? { "content-type": "application/json" } : {}),
        // Lets a caller (or a support engineer with curl) jump to the trace.
        "x-trace-id": span.spanContext().traceId,
        ...out.headers,
      });
      res.end(payload);
      span.end(hrNow());
    });
  });
}

export interface ClientCallOptions {
  method?: string;
  body?: unknown;
  /** Low-cardinality template for the span name, e.g. "/reserve". */
  template: string;
  timeoutMs?: number;
  /** http.request.resend_count for retries (0 = first attempt). */
  attempt?: number;
}

export interface ClientResult {
  status: number;
  body: any;
}

export class TimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

export type Client = (path: string, opts: ClientCallOptions) => Promise<ClientResult>;

/** A traced HTTP client bound to one downstream service. */
export function createClient(telemetry: Telemetry, baseUrl: string): Client {
  const duration: Histogram = telemetry.meter.createHistogram("http.client.request.duration", {
    unit: "s",
    description: "Duration of outbound HTTP requests",
  });
  const target = new URL(baseUrl);

  return async function call(path, opts) {
    const method = opts.method ?? "POST";
    const start = performance.now();
    const attrs: Attributes = {
      "http.request.method": method,
      "server.address": target.hostname,
      "server.port": Number(target.port),
      "url.template": opts.template,
    };
    const span: Span = telemetry.tracer.startSpan(`${method} ${opts.template}`, {
      kind: SpanKind.CLIENT,
      startTime: hrNow(),
      attributes: {
        ...attrs,
        "url.full": new URL(path, baseUrl).toString(),
        ...(opts.attempt ? { "http.request.resend_count": opts.attempt } : {}),
      },
    });
    const ctx = trace.setSpan(context.active(), span);
    const headers: Record<string, string> = { "content-type": "application/json" };
    propagation.inject(ctx, headers);

    let errorType: string | undefined;
    try {
      const res = await fetch(new URL(path, baseUrl), {
        method,
        headers,
        body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 2000),
      });
      const text = await res.text();
      span.setAttribute("http.response.status_code", res.status);
      attrs["http.response.status_code"] = res.status;
      // Client side: any 4xx/5xx is an error for this call.
      if (res.status >= 400) {
        errorType = String(res.status);
        span.setStatus({ code: SpanStatusCode.ERROR, message: errorType });
      }
      return { status: res.status, body: text ? JSON.parse(text) : undefined };
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      const isTimeout = e.name === "TimeoutError" || e.name === "AbortError";
      errorType = isTimeout ? "timeout" : e.name || "Error";
      span.recordException(e, hrNow());
      span.setStatus({ code: SpanStatusCode.ERROR, message: errorType });
      throw isTimeout ? new TimeoutError(`${method} ${opts.template} timed out`) : e;
    } finally {
      if (errorType) {
        span.setAttribute("error.type", errorType);
        attrs["error.type"] = errorType;
      }
      duration.record((performance.now() - start) / 1000, attrs);
      span.end(hrNow());
    }
  };
}

export function listen(server: http.Server, port = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") return reject(new Error("no address"));
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

export function close(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}
