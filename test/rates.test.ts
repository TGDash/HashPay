import { afterEach, describe, expect, it, vi } from "vitest";
import { currentMarketRates, marketAmount, payAmount, ratesNeedRefresh, syncMarketRates } from "@/server/services/app/settings";
import { checkoutData } from "@/server/services/orders/checkout";
import type { AppEnv } from "@/server/types/env";
import { sqliteEnv } from "./sqlite";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("market rates", () => {
  it("syncs fiat rates and keeps stablecoins fixed at 1 USD", async () => {
    const syncedAt = Math.floor(Date.parse("2026-07-04T06:00:00Z") / 1000);
    vi.useFakeTimers();
    vi.setSystemTime(syncedAt * 1000);
    const configs = new Map<string, string | null>();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("open.er-api.com")) return json({ rates: { CNY: 7.18, EUR: 0.91, GBP: 0.78, TWD: 31.5 }, result: "success" });
      if (url.includes("bybit.com")) return json({
        result: {
          list: [
            { lastPrice: "610", symbol: "BNBUSDT" },
            { lastPrice: "3200", symbol: "ETHUSDT" },
            { lastPrice: "0.9", symbol: "POLUSDT" },
            { lastPrice: "0.12", symbol: "TRXUSDT" },
          ],
        },
        retCode: 0,
      });
      if (url.includes("coinbase.com")) return json({ data: { rates: { USD: "3" } } });
      throw new Error(`unexpected fetch ${url}`);
    });

    const rates = await syncMarketRates(env(configs));

    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(rates.fiatPerUSD.CNY).toBe(7.18);
    expect(rates.assetUSD.ETH).toBe(3200);
    expect(payAmount(71.8, "CNY", "USDT", rate(rates))).toBe(10);
    expect(payAmount(71.8, "CNY", "USDC", rate(rates))).toBe(10);
    expect(payAmount(6400, "USD", "ETH", rate(rates))).toBe(2);
    expect(JSON.parse(configs.get("market_rates") || "{}")).toEqual({
      assetSyncedAt: { BNB: syncedAt, ETH: syncedAt, GRAM: syncedAt, MATIC: syncedAt, TRX: syncedAt },
      assetUSD: { BNB: 610, ETH: 3200, GRAM: 3, MATIC: 0.9, TRX: 0.12, USDC: 1, USDT: 1 },
      fiatPerUSD: { CNY: 7.18, EUR: 0.91, GBP: 0.78, TWD: 31.5, USD: 1 },
      syncedAt,
    });
    await expect(currentMarketRates(env(configs))).resolves.toMatchObject({ syncedAt });
  });

  it("does not mark default rates as freshly synced when the fiat API fails", async () => {
    const configs = new Map<string, string | null>();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network failed"));

    const rates = await syncMarketRates(env(configs));

    expect(rates.messageKey).toBe("settings.rate_error_fiat");
    expect(rates.fiatPerUSD.CNY).toBe(7.2);
    await expect(currentMarketRates(env(configs))).resolves.toMatchObject({
      messageKey: "settings.rate_error_fiat",
      syncedAt: 0,
    });
  });

  it("keeps the last successful fiat rate when a later sync fails", async () => {
    const configs = new Map<string, string | null>([
      ["market_rates", JSON.stringify({
        assetUSD: { BNB: 600, ETH: 3000, GRAM: 2.8, MATIC: 0.8, TRX: 0.1, USDC: 1, USDT: 1 },
        fiatPerUSD: { CNY: 6.8, EUR: 0.9, GBP: 0.77, TWD: 31, USD: 1 },
        syncedAt: 1_783_148_400,
      })],
    ]);
    vi.useFakeTimers();
    vi.setSystemTime(Date.parse("2026-07-04T08:00:00Z"));
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network failed"));

    const rates = await syncMarketRates(env(configs));

    expect(rates.messageKey).toBe("settings.rate_error_fiat");
    expect(rates.fiatPerUSD.CNY).toBe(6.8);
    expect(rates.assetUSD.ETH).toBe(3000);
    expect(rates.syncedAt).toBe(1_783_148_400);
    await expect(currentMarketRates(env(configs))).resolves.toMatchObject({
      messageKey: "settings.rate_error_fiat",
      syncedAt: 1_783_148_400,
    });
  });

  it("keeps each fetched price when another ticker or API fails", async () => {
    const ts = Math.floor(Date.parse("2026-07-04T06:00:00Z") / 1000);
    vi.useFakeTimers();
    vi.setSystemTime(ts * 1000);
    const configs = new Map<string, string | null>();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("open.er-api.com")) return json({ rates: { CNY: 7.18 }, result: "success" });
      if (url.includes("bybit.com")) return json({ result: { list: [{ lastPrice: "2000", symbol: "ETHUSDT" }] }, retCode: 0 });
      return json({}, 500);
    });

    const rates = await syncMarketRates(env(configs));

    expect(rates.messageKey).toBe("settings.rate_error_crypto");
    expect(rates.assetUSD.ETH).toBe(2000);
    expect(rates.assetSyncedAt).toEqual({ ETH: ts });
    expect(payAmount(2000, "USD", "ETH", rate(rates))).toBe(1);
    // Never fetched: the compiled-in default must not be used to quote.
    expect(() => payAmount(10, "USD", "TRX", rate(rates))).toThrow(expect.objectContaining({ key: "errors.rate_stale", status: 503 }));
    expect(ratesNeedRefresh(rates)).toBe(true);
  });

  it("refuses to quote a volatile asset from a price older than two hours", () => {
    const ts = Math.floor(Date.now() / 1000);
    const rates = {
      assetSyncedAt: { BNB: ts, ETH: ts - 3 * 3600, GRAM: ts, MATIC: ts, TRX: ts },
      assetUSD: { BNB: 610, ETH: 3200, GRAM: 3, MATIC: 0.9, TRX: 0.12, USDC: 1, USDT: 1 },
      fiatPerUSD: { CNY: 7.2, EUR: 0.93, GBP: 0.79, TWD: 32, USD: 1 },
      syncedAt: ts,
    };

    expect(() => payAmount(3200, "USD", "ETH", rate(rates))).toThrow(expect.objectContaining({ key: "errors.rate_stale" }));
    expect(() => payAmount(1, "ETH", "USDT", rate(rates))).toThrow(expect.objectContaining({ key: "errors.rate_stale" }));
    expect(payAmount(1, "ETH", "ETH", rate(rates))).toBe(1);
    expect(payAmount(0.12, "USD", "TRX", rate(rates))).toBe(1);
    expect(ratesNeedRefresh(rates)).toBe(true);
    expect(ratesNeedRefresh({ ...rates, assetSyncedAt: { ...rates.assetSyncedAt, ETH: ts } })).toBe(false);
  });

  it("leaves assets without a recent price out of checkout", async () => {
    const { env: db, sqlite } = sqliteEnv({ APP_SECRET: "test-secret" });
    const ts = Math.floor(Date.now() / 1000);
    sqlite.prepare("INSERT INTO payments(driver, name, status, address, assets, credentials, created_at, updated_at) VALUES('trc20', 'trc20', 'enabled', 'TY1ykSFu8N4mZgxsJABLGdhcs91h1N2qR2', '[\"usdt\",\"trx\"]', '{}', 0, 0)").run();
    sqlite.prepare("INSERT INTO orders(id, merchant, merchant_no, status, amount, currency, payment, expire_at, created_at, updated_at) VALUES('order', 'INLINE', 'order', 'pending', 10, 'USDT', '{}', ?, ?, ?)").run(ts + 300, ts, ts);

    const checkout = await checkoutData(db, "order");

    expect(checkout.options.map((option) => option.asset)).toEqual(["usdt"]);
  });

  it("keeps market conversion separate from payable amount adjustment", () => {
    const rates = {
      assetUSD: { BNB: 610, ETH: 3200, GRAM: 3, MATIC: 0.9, TRX: 0.12, USDC: 1, USDT: 1 },
      fiatPerUSD: { CNY: 7.2, EUR: 0.93, GBP: 0.79, TWD: 32, USD: 1 },
      syncedAt: 0,
    };
    const adjusted = rate(rates, 2);

    expect(marketAmount(1, "USD", "CNY", adjusted)).toBe(7.2);
    expect(payAmount(72, "CNY", "USDT", adjusted)).toBe(9.81);
  });
});

function env(configs: Map<string, string | null>) {
  return {
    DB: {
      prepare(sql: string) {
        let values: unknown[] = [];
        return {
          bind(...args: unknown[]) {
            values = args;
            return this;
          },
          async first() {
            if (sql.includes("SELECT value FROM configs")) {
              const key = String(values[0]);
              return configs.has(key) ? { value: configs.get(key) } : null;
            }
            return null;
          },
          async run() {
            if (sql.includes("INSERT INTO configs")) configs.set(String(values[0]), values[1] as string | null);
            return {};
          },
        };
      },
    },
  } as unknown as AppEnv;
}

function rate(rates: Awaited<ReturnType<typeof syncMarketRates>>, rateAdjust = 0) {
  return {
    rates,
    settings: {
      currency: "CNY",
      dynamicMatch: false,
      fastConfirm: true,
      matchMax: 0,
      matchMin: 0,
      rateAdjust,
      timeout: 5,
    },
  };
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    headers: { "content-type": "application/json" },
    status,
  });
}
