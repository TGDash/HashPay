import { afterEach, describe, expect, it, vi } from "vitest";
import { recordScan, findPayment } from "@/server/payments/channels";
import { checkPendingPayments, selectCheckoutPayment } from "@/server/services/orders/checkout";
import { latePaymentSeconds } from "@/server/services/orders/repository";
import { trc20Assets } from "@/shared/payments";
import type { PaymentSnapshot } from "@/shared/types/domain";
import { sqliteEnv } from "./sqlite";

const address = "TY1ykSFu8N4mZgxsJABLGdhcs91h1N2qR2";
const now = () => Math.floor(Date.now() / 1000);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function setup() {
  const { env, sqlite } = sqliteEnv({ APP_SECRET: "test-secret" });
  sqlite.prepare("INSERT INTO payments(id, driver, name, status, address, assets, credentials, created_at, updated_at) VALUES(1, 'trc20', 'trc20', 'enabled', ?, '[\"usdt\"]', '{}', 0, 0)").run(address);
  const insertOrder = (id: string, input: { assignedAt?: number; createdAt: number; expireAt: number; payment?: Partial<PaymentSnapshot>; status?: string }) => {
    const payment = input.payment === undefined ? {} : { address, amount: 10, currency: "usdt", driver: "trc20", ...input.payment, ...(input.assignedAt ? { assignedAt: input.assignedAt } : {}) };
    sqlite.prepare("INSERT INTO orders(id, merchant, merchant_no, status, amount, currency, payway, payment, expire_at, created_at, updated_at) VALUES(?, 'INLINE', ?, ?, 10, 'USDT', ?, ?, ?, ?, ?)")
      .run(id, id, input.status ?? "pending", input.payment === undefined ? null : 1, JSON.stringify(payment), input.expireAt, input.createdAt, input.createdAt);
  };
  const status = (id: string) => (sqlite.prepare("SELECT status FROM orders WHERE id = ?").get(id) as { status: string }).status;
  return { env, insertOrder, sqlite, status };
}

function tronGrid(transfers: Array<{ hash: string; time: number; value: string }>) {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({
    data: transfers.map((transfer) => ({
      block_timestamp: transfer.time * 1000,
      to: address,
      token_info: { address: trc20Assets.usdt.contract, decimals: 6, symbol: "USDT" },
      transaction_id: transfer.hash,
      type: "Transfer",
      value: transfer.value,
    })),
  }))));
}

describe("late payments", () => {
  it("keeps an expired order's amount reserved during the late-payment window", async () => {
    const { env, insertOrder } = setup();
    const ts = now();
    insertOrder("recently-expired", { createdAt: ts - 600, expireAt: ts - 300, status: "expired", payment: {} });
    insertOrder("new-order", { createdAt: ts, expireAt: ts + 300 });

    await expect(selectCheckoutPayment(env, "new-order", "usdt", "trc20")).resolves.toMatchObject({ amount: 10.01 });
  });

  it("releases the amount once the late-payment window has passed", async () => {
    const { env, insertOrder } = setup();
    const ts = now();
    insertOrder("long-expired", { createdAt: ts - latePaymentSeconds - 600, expireAt: ts - latePaymentSeconds - 60, status: "expired", payment: {} });
    insertOrder("new-order", { createdAt: ts, expireAt: ts + 300 });

    await expect(selectCheckoutPayment(env, "new-order", "usdt", "trc20")).resolves.toMatchObject({ amount: 10 });
  });

  it("records when the amount was assigned", async () => {
    const { env, insertOrder } = setup();
    const ts = now();
    insertOrder("new-order", { createdAt: ts - 120, expireAt: ts + 300 });

    const snapshot = await selectCheckoutPayment(env, "new-order", "usdt", "trc20");

    expect(snapshot.assignedAt).toBeGreaterThanOrEqual(ts);
  });

  it("does not match a transfer made before the order was handed its amount", async () => {
    const { env, insertOrder, status } = setup();
    const ts = now();
    insertOrder("reselected", { assignedAt: ts - 60, createdAt: ts - 240, expireAt: ts + 60, payment: {} });
    tronGrid([{ hash: "earlier-payer", time: ts - 120, value: "10000000" }]);

    await checkPendingPayments(env);

    expect(status("reselected")).toBe("pending");
  });

  it("credits a late-seen transfer to its own recently expired order", async () => {
    const { env, insertOrder, status } = setup();
    const ts = now();
    insertOrder("late", { assignedAt: ts - 600, createdAt: ts - 600, expireAt: ts - 300, payment: {}, status: "expired" });
    tronGrid([{ hash: "late-transfer", time: ts - 320, value: "10000000" }]);

    await checkPendingPayments(env);

    expect(status("late")).toBe("paid");
  });
});

describe("scan failures", () => {
  it("keeps a channel enabled when only the scan fails", async () => {
    const { env, sqlite } = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ data: [], success: true }))));

    await recordScan(env, await findPayment(env, 1), { error: "429 Too Many Requests", status: "error" });

    expect(sqlite.prepare("SELECT status FROM payments WHERE id = 1").get()).toEqual({ status: "enabled" });
  });

  it("marks the channel as an error when its health check fails too", async () => {
    const { env, sqlite } = setup();
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn(async () => new Response("down", { status: 503 })));

    await recordScan(env, await findPayment(env, 1), { error: "HTTP 503", status: "error" });

    expect(sqlite.prepare("SELECT status FROM payments WHERE id = 1").get()).toEqual({ status: "error" });
  });
});
