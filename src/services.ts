// Three small services: orders (the one a customer calls) and two fake
// downstreams, inventory and payments. Each has its own Telemetry, so in a
// trace they show up as three service.name values joined by traceparent.
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { SpanKind, SpanStatusCode, trace, type Counter } from "@opentelemetry/api";
import { createClient, createServer, HttpError, TimeoutError, type Route, type Client } from "./http-kit.ts";
import { sleep, type Faults } from "./faults.ts";
import { hrNow, type Telemetry } from "./telemetry.ts";
import type { LogSink } from "./log.ts";

async function applyFault(faults: Faults | undefined): Promise<void> {
  if (!faults) return;
  const f = faults.next();
  if (f.delayMs) await sleep(f.delayMs);
  if (f.fail) throw new HttpError(503, "unavailable", "injected fault");
}

// ---------------------------------------------------------------- inventory

export function inventoryService(tel: Telemetry, opts: { faults?: Faults; stock?: Record<string, number>; logSink?: LogSink } = {}) {
  const stock = new Map(Object.entries(opts.stock ?? { "sku-tee": 1_000_000, "sku-mug": 1_000_000, "sku-rare": 1 }));
  const reservations = new Map<string, { sku: string; qty: number }>();
  const routes: Route[] = [
    {
      method: "POST",
      route: "/reserve",
      handler: async ({ body, log }) => {
        await applyFault(opts.faults);
        const { sku, qty } = (body ?? {}) as { sku?: string; qty?: number };
        if (typeof sku !== "string" || !Number.isInteger(qty) || qty! < 1) throw new HttpError(400, "invalid_request");
        const have = stock.get(sku);
        if (have === undefined) throw new HttpError(404, "unknown_sku");
        if (have < qty!) {
          log.info("out of stock", { sku, qty, have });
          throw new HttpError(409, "out_of_stock");
        }
        stock.set(sku, have - qty!);
        const id = `res_${randomUUID()}`;
        reservations.set(id, { sku, qty: qty! });
        trace.getActiveSpan()?.setAttribute("app.reservation.id", id);
        return { status: 200, body: { reservationId: id } };
      },
    },
    {
      method: "POST",
      route: "/release",
      handler: async ({ body }) => {
        const { reservationId } = (body ?? {}) as { reservationId?: string };
        const r = reservationId ? reservations.get(reservationId) : undefined;
        if (!r) throw new HttpError(404, "unknown_reservation");
        reservations.delete(reservationId!);
        stock.set(r.sku, (stock.get(r.sku) ?? 0) + r.qty);
        return { status: 200, body: { released: true } };
      },
    },
  ];
  return {
    server: createServer({ telemetry: tel, serviceName: "inventory", routes, logSink: opts.logSink }),
    stockOf: (sku: string) => stock.get(sku),
    openReservations: () => reservations.size,
  };
}

// ----------------------------------------------------------------- payments

export function paymentsService(tel: Telemetry, opts: { faults?: Faults; logSink?: LogSink } = {}) {
  const charges = new Map<string, number>();
  const routes: Route[] = [
    {
      method: "POST",
      route: "/charge",
      handler: async ({ body, log }) => {
        await applyFault(opts.faults);
        const { amountCents, cardToken } = (body ?? {}) as { amountCents?: number; cardToken?: string };
        if (!Number.isInteger(amountCents) || amountCents! <= 0 || typeof cardToken !== "string") {
          throw new HttpError(400, "invalid_request");
        }
        if (cardToken === "tok_declined") {
          log.info("card declined", { amountCents, cardToken });
          throw new HttpError(402, "card_declined");
        }
        const id = `ch_${randomUUID()}`;
        charges.set(id, amountCents!);
        return { status: 200, body: { chargeId: id } };
      },
    },
  ];
  return {
    server: createServer({ telemetry: tel, serviceName: "payments", routes, logSink: opts.logSink }),
    chargeCount: () => charges.size,
  };
}

// ------------------------------------------------------------------- orders

const CATALOG: Record<string, number> = { "sku-tee": 2400, "sku-mug": 1500, "sku-rare": 99_00 };

export interface OrdersOptions {
  inventoryUrl: string;
  paymentsUrl: string;
  dbPath?: string;
  /** Per-attempt timeout for downstream calls. */
  timeoutMs?: number;
  logSink?: LogSink;
}

export function ordersService(tel: Telemetry, opts: OrdersOptions) {
  const db = new DatabaseSync(opts.dbPath ?? ":memory:");
  db.exec(`CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL,
    amount_cents INTEGER NOT NULL, charge_id TEXT NOT NULL,
    trace_id TEXT NOT NULL, created_at TEXT NOT NULL)`);
  const insert = db.prepare(
    "INSERT INTO orders (id, sku, qty, amount_cents, charge_id, trace_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  const select = db.prepare("SELECT * FROM orders WHERE id = ?");

  const inventory: Client = createClient(tel, opts.inventoryUrl);
  const payments: Client = createClient(tel, opts.paymentsUrl);
  const timeoutMs = opts.timeoutMs ?? 800;
  const outcomes: Counter = tel.meter.createCounter("app.orders.outcome", {
    description: "Order attempts by outcome",
  });

  /** A manual CLIENT span for a database call (db.* semantic conventions). */
  function dbSpan<T>(operation: string, query: string, fn: () => T): T {
    return tel.tracer.startActiveSpan(
      `${operation} orders`,
      {
        kind: SpanKind.CLIENT,
        startTime: hrNow(),
        attributes: {
          "db.system.name": "sqlite",
          "db.operation.name": operation,
          "db.collection.name": "orders",
          "db.query.text": query,
        },
      },
      (span) => {
        try {
          return fn();
        } catch (err) {
          span.recordException(err as Error, hrNow());
          span.setStatus({ code: SpanStatusCode.ERROR });
          throw err;
        } finally {
          span.end(hrNow());
        }
      },
    );
  }

  /** Charge with one retry on 503 or timeout. Each attempt is its own span. */
  async function charge(amountCents: number, cardToken: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await payments("/charge", { template: "/charge", body: { amountCents, cardToken }, timeoutMs, attempt });
        if (res.status === 503 && attempt === 0) continue;
        return res;
      } catch (err) {
        if (err instanceof TimeoutError && attempt === 0) continue;
        throw err;
      }
    }
  }

  const routes: Route[] = [
    {
      method: "POST",
      route: "/orders",
      handler: async ({ body, log }) => {
        const span = trace.getActiveSpan();
        const { sku, qty, cardToken } = (body ?? {}) as { sku?: string; qty?: number; cardToken?: string };
        const price = typeof sku === "string" ? CATALOG[sku] : undefined;
        if (price === undefined || !Number.isInteger(qty) || qty! < 1 || qty! > 50 || typeof cardToken !== "string") {
          outcomes.add(1, { "app.order.outcome": "invalid" });
          throw new HttpError(400, "invalid_request");
        }
        const amountCents = price * qty!;
        span?.setAttributes({ "app.order.sku": sku!, "app.order.qty": qty!, "app.order.amount_cents": amountCents });

        let reserve;
        try {
          reserve = await inventory("/reserve", { template: "/reserve", body: { sku, qty }, timeoutMs });
        } catch (err) {
          outcomes.add(1, { "app.order.outcome": "inventory_error" });
          log.error("inventory call failed", { error: (err as Error).message });
          throw new HttpError(504, "inventory_timeout");
        }
        if (reserve.status === 409) {
          outcomes.add(1, { "app.order.outcome": "out_of_stock" });
          throw new HttpError(409, "out_of_stock");
        }
        if (reserve.status !== 200) {
          outcomes.add(1, { "app.order.outcome": "inventory_error" });
          throw new HttpError(502, "inventory_unavailable");
        }
        const reservationId: string = reserve.body.reservationId;

        let paid;
        try {
          paid = await charge(amountCents, cardToken!);
        } catch (err) {
          paid = { status: 504, body: undefined, error: err as Error };
        }
        if (paid.status !== 200) {
          // Compensate: give the stock back. Shows up in the trace as its own call.
          span?.addEvent("compensation.release_reservation", { "app.reservation.id": reservationId }, hrNow());
          await inventory("/release", { template: "/release", body: { reservationId }, timeoutMs }).catch((e) =>
            log.error("release failed, reservation leaked", { reservationId, error: (e as Error).message }),
          );
          if (paid.status === 402) {
            outcomes.add(1, { "app.order.outcome": "declined" });
            throw new HttpError(402, "card_declined");
          }
          outcomes.add(1, { "app.order.outcome": "payment_error" });
          log.error("payment failed after retry", { status: paid.status, cardToken });
          throw new HttpError(502, "payment_unavailable");
        }

        const id = `ord_${randomUUID()}`;
        const traceId = span?.spanContext().traceId ?? "";
        dbSpan("INSERT", "INSERT INTO orders (...) VALUES (?, ?, ?, ?, ?, ?, ?)", () =>
          insert.run(id, sku!, qty!, amountCents, paid.body.chargeId, traceId, new Date().toISOString()),
        );
        outcomes.add(1, { "app.order.outcome": "placed" });
        log.info("order placed", { orderId: id, amountCents });
        return { status: 201, body: { id, amountCents, chargeId: paid.body.chargeId } };
      },
    },
    {
      method: "GET",
      route: "/orders/:id",
      handler: ({ params }) => {
        const row = dbSpan("SELECT", "SELECT * FROM orders WHERE id = ?", () => select.get(params.id!));
        if (!row) throw new HttpError(404, "not_found");
        return { status: 200, body: row };
      },
    },
    { method: "GET", route: "/healthz", handler: () => ({ status: 200, body: { ok: true } }) },
  ];

  const server = createServer({ telemetry: tel, serviceName: "orders", routes, logSink: opts.logSink });
  server.on("close", () => db.close());
  return { server, db };
}
