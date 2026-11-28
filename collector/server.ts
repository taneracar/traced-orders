// The dev collector: an OTLP/HTTP (JSON) receiver plus a read API and the
// dashboard's static files. Point any OTLP/HTTP JSON exporter at it.
import http from "node:http";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { OtlpError, parseMetrics, parseTraces } from "./otlp.ts";
import { defaultSlo, TelemetryStore, type SloConfig } from "./store.ts";

const DASHBOARD_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dashboard");
const MAX_BODY = 8 * 1024 * 1024;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

/**
 * Map a URL path to a file inside the dashboard folder, or null. WHATWG URL
 * parsing already removes "..", so this guard is defence in depth for any
 * path that reaches it some other way.
 */
export function resolveStatic(pathname: string, root = DASHBOARD_DIR): string | null {
  const rel = pathname === "/" || pathname.startsWith("/trace/") ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.resolve(root, rel);
  return file.startsWith(root + path.sep) ? file : null;
}

export interface CollectorOptions {
  store?: TelemetryStore;
  slo?: SloConfig;
  now?: () => number;
}

class BodyError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

async function readJson(req: http.IncomingMessage): Promise<unknown> {
  const type = (req.headers["content-type"] ?? "").split(";")[0]!.trim();
  if (type !== "application/json") {
    // OTLP/HTTP protobuf is the other legal encoding; this receiver only does JSON.
    throw new BodyError(415, "only application/json (OTLP JSON encoding) is supported");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new BodyError(413, "body too large");
    chunks.push(c as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new BodyError(400, "invalid JSON");
  }
}

function send(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

const HEX32 = /^[0-9a-f]{32}$/;

export function createCollector(opts: CollectorOptions = {}) {
  const store = opts.store ?? new TelemetryStore();
  const slo = opts.slo ?? defaultSlo(Number(process.env.SLO_WINDOW_SCALE ?? 1));
  const now = opts.now ?? Date.now;
  const stats = { spans: 0, metricBatches: 0, rejected: 0 };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (req.method === "POST" && url.pathname === "/v1/traces") {
        const rows = parseTraces(await readJson(req));
        stats.spans += store.addSpans(rows);
        return send(res, 200, { partialSuccess: {} });
      }
      if (req.method === "POST" && url.pathname === "/v1/metrics") {
        store.addMetrics(parseMetrics(await readJson(req)));
        stats.metricBatches++;
        return send(res, 200, { partialSuccess: {} });
      }
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });

      if (url.pathname === "/api/overview") {
        const windowS = Math.min(Math.max(Number(url.searchParams.get("window") ?? 300), 5), 6 * 3600);
        return send(res, 200, { ...store.overview(windowS * 1000, now()), ingest: stats });
      }
      if (url.pathname === "/api/slo") return send(res, 200, store.slo(slo, now()));
      if (url.pathname === "/api/traces") {
        return send(
          res,
          200,
          store.traces({
            limit: Math.min(Number(url.searchParams.get("limit") ?? 50), 200),
            service: url.searchParams.get("service") || undefined,
            errorsOnly: url.searchParams.get("errors") === "1",
            minMs: Number(url.searchParams.get("minMs") ?? 0),
            // Spans of a trace arrive from three exporters at different times;
            // hide the last couple of seconds so the list shows whole traces.
            startedBefore: now() - Number(url.searchParams.get("settleMs") ?? 2000),
          }),
        );
      }
      const m = /^\/api\/traces\/([^/]+)$/.exec(url.pathname);
      if (m) {
        const id = m[1]!.toLowerCase();
        if (!HEX32.test(id)) return send(res, 400, { error: "trace id must be 32 hex characters" });
        const t = store.trace(id);
        return t ? send(res, 200, t) : send(res, 404, { error: "trace not found" });
      }

      // Static dashboard. Resolve inside DASHBOARD_DIR only.
      const file = resolveStatic(url.pathname);
      if (!file) return send(res, 404, { error: "not found" });
      try {
        const data = await readFile(file);
        res.writeHead(200, { "content-type": TYPES[path.extname(file)] ?? "application/octet-stream" });
        res.end(data);
      } catch {
        send(res, 404, { error: "not found" });
      }
    } catch (err) {
      stats.rejected++;
      if (err instanceof BodyError) return send(res, err.status, { error: err.message });
      if (err instanceof OtlpError) return send(res, 400, { error: err.message });
      send(res, 500, { error: "internal error" });
    }
  });

  const pruner = setInterval(() => store.prune(now()), 60_000);
  pruner.unref();
  server.on("close", () => clearInterval(pruner));
  return { server, store, stats };
}
