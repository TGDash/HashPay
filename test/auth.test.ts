import { describe, expect, it } from "vitest";
import { createApp } from "@/server/http/app";
import { confirmLoginPin, consumeLoginPin, createLoginChallenge } from "@/server/services/auth/pin";
import { signSession, verifySession } from "@/server/services/auth/session";
import type { AppEnv } from "@/server/types/env";
import { sqliteEnv } from "./sqlite";

// Real SQLite so the PIN SQL (json_extract, RETURNING) is exercised as D1 would run it.
function testEnv(extra: Partial<AppEnv> = {}) {
  return sqliteEnv({ APP_SECRET: "test-secret", ...extra }).env;
}

describe("jwt session", () => {
  it("signs and verifies telegram user", async () => {
    const env = { APP_SECRET: "test-secret" } as AppEnv;
    const token = await signSession(env, { firstName: "Admin", id: 123, lastName: "User" });
    await expect(verifySession(env, token)).resolves.toMatchObject({ firstName: "Admin", id: 123, lastName: "User" });
  });

  it("rejects a tampered or foreign token as an invalid session, not an internal error", async () => {
    const env = { APP_SECRET: "test-secret" } as AppEnv;
    const token = await signSession({ APP_SECRET: "another-secret" } as AppEnv, { firstName: "Admin", id: 123, lastName: "User" });
    await expect(verifySession(env, token)).rejects.toMatchObject({ key: "errors.session_invalid", status: 401 });
    await expect(verifySession(env, "not-a-jwt")).rejects.toMatchObject({ key: "errors.session_invalid", status: 401 });
  });
});

describe("web login pin", () => {
  it("only authenticates after bot confirmation and consumes once", async () => {
    const env = testEnv();
    const { challenge, command } = await createLoginChallenge(env, "123456");

    expect(command).toBe("/login 123456");
    await expect(consumeLoginPin(env, "123456", challenge)).resolves.toBeNull();

    await confirmLoginPin(env, "123456", { firstName: "Admin", id: 123, lastName: "" });
    await expect(consumeLoginPin(env, "123456", challenge)).resolves.toMatchObject({ firstName: "Admin", id: 123 });
    await expect(consumeLoginPin(env, "123456", challenge)).resolves.toBeNull();
  });

  it("keeps the confirmed PIN usable after wrong guesses", async () => {
    const env = testEnv();
    const { challenge } = await createLoginChallenge(env, "123456");
    await confirmLoginPin(env, "123456", { firstName: "Admin", id: 123, lastName: "" });

    for (let guess = 0; guess < 5; guess += 1) {
      const pin = String(100000 + guess);
      const attempt = await createLoginChallenge(env, pin);
      await expect(consumeLoginPin(env, pin, attempt.challenge)).resolves.toBeNull();
    }

    await expect(consumeLoginPin(env, "123456", challenge)).resolves.toMatchObject({ id: 123 });
  });
});

describe("rate limit", () => {
  it("limits PIN login and public payment checks per client IP", async () => {
    const keys: string[] = [];
    // Allows only the first request, so every later route must answer 429 from the limiter.
    const env = testEnv({ RATE_LIMIT: { limit: async ({ key }) => (keys.push(key), { success: keys.length === 1 }) } });
    const app = createApp();
    const check = (ip: string) => app.request("/api/checkout/missing/check", { headers: { "cf-connecting-ip": ip }, method: "POST" }, env);

    const created = await app.request("/api/admin/session/pin", {
      body: JSON.stringify({ pin: "123456" }),
      headers: { "cf-connecting-ip": "2001:db8:1:2:3:4:5:6", "content-type": "application/json" },
      method: "POST",
    }, env);
    expect(created.status).toBe(200);
    const { challenge } = await created.json() as { challenge: string };

    const polled = await app.request(`/api/admin/session/pin/123456?challenge=${challenge}`, { headers: { "cf-connecting-ip": "2001:db8:1:2::9" } }, env);
    const checked = [await check("2001:db8::1"), await check("2001:db8::2"), await check("203.0.113.7")];
    expect([polled, ...checked].map((response) => response.status)).toEqual([429, 429, 429, 429]);
    await expect(checked[0].json()).resolves.toEqual({ error: { key: "errors.rate_limited", params: {} } });
    // Every address in one /64 shares a key, however "::" compresses it.
    expect(keys).toEqual(["login:2001:db8:1:2", "login:2001:db8:1:2", "check:2001:db8:0:0", "check:2001:db8:0:0", "check:203.0.113.7"]);
  });
});
