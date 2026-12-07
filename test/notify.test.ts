import { afterEach, describe, expect, it, vi } from "vitest";
import { callbackPublicKey, deliverNotify } from "@/server/services/orders/notifications";
import { decryptCallbackEnvelope, verifyRsaSha256, type CallbackEnvelope } from "@/server/utils/crypto";
import { generateRsaKeyPair } from "@/server/utils/crypto";
import { signEzfp } from "@/server/services/merchants/ezfp";
import type { AppEnv } from "@/server/types/env";

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("notify", () => {
  it("records HTTP failures for cron-driven retry without throwing", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 503 }));
    const pair = await generateRsaKeyPair();
    const state = notifyEnv({
      attempts: 2,
      callback: "https://merchant.test/callback",
      merchant: "merchant-a",
      payload_json: "{\"ok\":true}",
      authKey: pair.publicKeyPem,
      status: "pending",
    });

    await expect(deliverNotify(state.env, 9)).resolves.toBeUndefined();

    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.params).toEqual(["retry", 3, 1_980, "HTTP 503", 1_800, 9]);
  });

  it("marks the final retry as failed", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("network down"));
    const pair = await generateRsaKeyPair();
    const state = notifyEnv({
      attempts: 7,
      callback: "https://merchant.test/callback",
      merchant: "merchant-a",
      payload_json: "{\"ok\":true}",
      authKey: pair.publicKeyPem,
      status: "retry",
    });

    await expect(deliverNotify(state.env, 10)).resolves.toBeUndefined();

    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]?.params).toEqual(["failed", 8, 2_480, "network down", 2_000, 10]);
  });

  it("ignores already failed notifications", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch");
    const state = notifyEnv({
      attempts: 8,
      callback: "https://merchant.test/callback",
      merchant: "merchant-a",
      payload_json: "{}",
      authKey: "",
      status: "failed",
    });

    await deliverNotify(state.env, 11);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(state.runs).toEqual([]);
  });

  it("encrypts callback delivery payloads for the merchant private key", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
    const pair = await generateRsaKeyPair();
    const state = notifyEnv({
      attempts: 0,
      callback: "https://merchant.test/callback",
      merchant: "merchant-a",
      payload_json: "{\"ok\":true}",
      authKey: pair.publicKeyPem,
      status: "pending",
    });

    await deliverNotify(state.env, 12);

    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = new Headers(init.headers);
    expect(headers.get("x-hashpay-merchant")).toBe("merchant-a");
    expect(headers.get("x-hashpay-timestamp")).toBe("1800");
    expect(headers.get("x-hashpay-encryption")).toBe("RSA-OAEP-256+A256GCM");
    const encrypted = JSON.parse(String(init.body)) as CallbackEnvelope;
    expect(encrypted.alg).toBe("RSA-OAEP-256+A256GCM");
    expect(encrypted.data).not.toContain("\"ok\":true");
    const decrypted = JSON.parse(await decryptCallbackEnvelope(pair.privateKeyPem, encrypted)) as { payload: { ok: boolean }; timestamp: number };
    expect(decrypted).toEqual({ payload: { ok: true }, timestamp: 1800 });
  });

  it("signs encrypted callbacks with the gateway key so a holder of the merchant public key cannot forge them", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("", { status: 200 }));
    const pair = await generateRsaKeyPair();
    const state = notifyEnv({
      attempts: 0,
      callback: "https://merchant.test/callback",
      merchant: "merchant-a",
      payload_json: "{\"ok\":true}",
      authKey: pair.publicKeyPem,
      status: "pending",
    });

    await deliverNotify(state.env, 12);
    await deliverNotify(state.env, 13);

    const { publicKey } = await callbackPublicKey(state.env);
    for (const [index, notifyId] of [12, 13].entries()) {
      const [, init] = fetchMock.mock.calls[index] as unknown as [string, RequestInit];
      const headers = new Headers(init.headers);
      const signed = `1800\n${notifyId}\n${String(init.body)}`;
      expect(headers.get("x-hashpay-notify-id")).toBe(String(notifyId));
      await expect(verifyRsaSha256(publicKey, headers.get("x-hashpay-signature")!, signed)).resolves.toBe(true);
      await expect(verifyRsaSha256(publicKey, headers.get("x-hashpay-signature")!, signed.replace("1800", "1801"))).resolves.toBe(false);
    }
    // The gateway key is created once and kept, and only its public half is exposed.
    expect(publicKey).toContain("BEGIN PUBLIC KEY");
    expect(state.configs.get("callback_signing_key")).not.toContain("BEGIN PRIVATE KEY");
  });

  it("delivers Ezfp callbacks as signed GET requests and requires success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000);
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("SUCCESS"));
    const state = notifyEnv({
      attempts: 0,
      callback: "https://merchant.test/callback?source=hashpay",
      currency: "USD",
      description: "VIP",
      merchant: "merchant-a",
      merchantNo: "ORDER-1001",
      merchantType: "ezfp",
      orderId: "hashpay-order",
      payload_json: "{}",
      payment: JSON.stringify({ _ezfp: { money: "12.30", param: "account-7", type: "custom" } }),
      authKey: "merchant-secret",
      status: "pending",
    });

    await deliverNotify(state.env, 13);

    const [rawUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const url = new URL(rawUrl);
    expect(init.method).toBe("GET");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      fiat: "USD",
      money: "12.30",
      name: "VIP",
      out_trade_no: "ORDER-1001",
      param: "account-7",
      pid: "merchant-a",
      sign_type: "MD5",
      source: "hashpay",
      trade_no: "hashpay-order",
      trade_status: "TRADE_SUCCESS",
      type: "custom",
    });
    expect(url.searchParams.get("sign")).toBe(signEzfp(Object.fromEntries(url.searchParams), "merchant-secret"));
    expect(state.runs[0]?.sql).toContain("status = 'done'");
  });

  it("retries Ezfp callbacks when the response body is not success", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("pending"));
    const state = notifyEnv({
      attempts: 1,
      callback: "https://merchant.test/callback",
      currency: "CNY",
      description: "Order",
      merchant: "merchant-a",
      merchantNo: "ORDER-RETRY",
      merchantType: "ezfp",
      orderId: "hashpay-retry",
      payload_json: "{}",
      payment: JSON.stringify({ _ezfp: { money: "1.00", param: "", type: "usdt" } }),
      authKey: "merchant-secret",
      status: "pending",
    });

    await deliverNotify(state.env, 14);

    expect(state.runs[0]?.params).toEqual(["retry", 2, 2_120, "Unexpected response: pending", 2_000, 14]);
  });
});

function notifyEnv(row: {
  attempts: number;
  callback: string | null;
  currency?: string;
  description?: string | null;
  merchant: string;
  merchantNo?: string;
  merchantType?: string | null;
  orderId?: string;
  payload_json: string;
  payment?: string;
  authKey: string | null;
  status: string;
}) {
  const runs: Array<{ params: unknown[]; sql: string }> = [];
  const configs = new Map<string, string>();
  const env = {
    APP_SECRET: "test-secret",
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
              const value = configs.get(String(values[0]));
              return value === undefined ? null : { value };
            }
            if (sql.includes("FROM notify")) {
              if (sql.includes("status IN") && row.status !== "pending" && row.status !== "retry") return null;
              return row;
            }
            return null;
          },
          async run() {
            if (sql.includes("INSERT INTO configs")) {
              if (!configs.has(String(values[0]))) configs.set(String(values[0]), String(values[1]));
              return {};
            }
            runs.push({ params: values, sql });
            return {};
          },
        };
      },
    },
  } as unknown as AppEnv;
  return { configs, env, runs };
}
