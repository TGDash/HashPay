import { describe, expect, it } from "vitest";
import { createApp } from "@/server/http/app";
import { approveLoginRequest, consumeLoginPin, createLoginRequest, denyLoginRequest, findLoginRequest, purgeLoginRequests } from "@/server/services/auth/pin";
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

const client = { country: "TW", ip: "203.0.113.7", userAgent: "Test Browser" };
const admin = { firstName: "Admin", id: 123, lastName: "" };

describe("web login pin", () => {
  it("issues a server-chosen PIN and only authenticates after approval, once", async () => {
    const env = testEnv();
    const { challenge, command, pin } = await createLoginRequest(env, client);

    expect(pin).toMatch(/^\d{8}$/);
    expect(command).toBe(`/login ${pin}`);
    await expect(findLoginRequest(env, pin)).resolves.toMatchObject(client);
    await expect(consumeLoginPin(env, pin, challenge)).resolves.toBeNull();

    await expect(approveLoginRequest(env, pin, admin)).resolves.toBe(true);
    await expect(consumeLoginPin(env, pin, challenge)).resolves.toMatchObject({ firstName: "Admin", id: 123 });
    await expect(consumeLoginPin(env, pin, challenge)).rejects.toMatchObject({ key: "errors.login_challenge_expired", status: 401 });
  });

  it("does not hand an approved PIN to a browser that only knows the PIN", async () => {
    const env = testEnv();
    const { challenge, pin } = await createLoginRequest(env, client);
    await approveLoginRequest(env, pin, admin);

    // Someone who saw the PIN cannot get a challenge for it: challenges are random and server-issued.
    await expect(consumeLoginPin(env, pin, "guessed-challenge")).rejects.toMatchObject({ status: 401 });
    await expect(consumeLoginPin(env, pin, challenge)).resolves.toMatchObject({ id: 123 });
  });

  it("keeps the approved PIN usable after wrong guesses", async () => {
    const env = testEnv();
    const { challenge, pin } = await createLoginRequest(env, client);
    await approveLoginRequest(env, pin, admin);

    for (let guess = 0; guess < 5; guess += 1) {
      const attempt = await createLoginRequest(env, client);
      await expect(consumeLoginPin(env, String(10_000_000 + guess), attempt.challenge)).rejects.toMatchObject({ status: 401 });
    }

    await expect(consumeLoginPin(env, pin, challenge)).resolves.toMatchObject({ id: 123 });
  });

  it("ends a denied or expired request", async () => {
    const env = testEnv();
    const denied = await createLoginRequest(env, client);
    await denyLoginRequest(env, denied.pin);
    await expect(approveLoginRequest(env, denied.pin, admin)).resolves.toBe(false);
    await expect(consumeLoginPin(env, denied.pin, denied.challenge)).rejects.toMatchObject({ status: 401 });

    const { sqlite, env: purgeEnv } = sqliteEnv({ APP_SECRET: "test-secret" });
    const stale = await createLoginRequest(purgeEnv, client);
    sqlite.prepare("UPDATE configs SET value = json_set(value, '$.expiresAt', 1)").run();
    await expect(findLoginRequest(purgeEnv, stale.pin)).resolves.toBeNull();
    await purgeLoginRequests(purgeEnv);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM configs WHERE key LIKE 'login_request:%'").get()).toEqual({ count: 0 });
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
      body: "{}",
      headers: { "cf-connecting-ip": "2001:db8:1:2:3:4:5:6", "content-type": "application/json" },
      method: "POST",
    }, env);
    expect(created.status).toBe(200);
    const { challenge, pin } = await created.json() as { challenge: string; pin: string };

    const polled = await app.request(`/api/admin/session/pin/${pin}?challenge=${challenge}`, { headers: { "cf-connecting-ip": "2001:db8:1:2::9" } }, env);
    const checked = [await check("2001:db8::1"), await check("2001:db8::2"), await check("203.0.113.7")];
    expect([polled, ...checked].map((response) => response.status)).toEqual([429, 429, 429, 429]);
    await expect(checked[0].json()).resolves.toEqual({ error: { key: "errors.rate_limited", params: {} } });
    // Every address in one /64 shares a key, however "::" compresses it.
    expect(keys).toEqual(["login:2001:db8:1:2", "login:2001:db8:1:2", "check:2001:db8:0:0", "check:2001:db8:0:0", "check:203.0.113.7"]);
  });
});
