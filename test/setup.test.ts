import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { errorBody } from "@/server/http/api";
import { startSetup } from "@/server/services/app/setup";
import { bindSetupAdmin } from "@/server/services/telegram/setup";
import { handleTelegramWebhook } from "@/server/services/telegram/bot";
import { upgradeWebhook } from "@/server/services/telegram/api";
import type { AppEnv, HonoEnv } from "@/server/types/env";
import { sqliteEnv } from "./sqlite";

const mocks = vi.hoisted(() => ({
  configureBotMiniApp: vi.fn(),
  ensureDefaultBanner: vi.fn(),
  syncMarketRates: vi.fn(),
}));

vi.mock("@/server/services/app/settings", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/server/services/app/settings")>(),
  syncMarketRates: mocks.syncMarketRates,
}));

vi.mock("@/server/services/images/banner", () => ({
  ensureDefaultBanner: mocks.ensureDefaultBanner,
}));

vi.mock("@/server/services/telegram/api", async () => {
  const actual = await vi.importActual<typeof import("@/server/services/telegram/api")>("@/server/services/telegram/api");
  return {
    ...actual,
    configureBotMiniApp: mocks.configureBotMiniApp,
  };
});

const telegram: Array<{ body: Record<string, unknown>; method: string }> = [];

beforeEach(() => {
  vi.clearAllMocks();
  telegram.length = 0;
  vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
    const method = String(url).split("/").pop() ?? "";
    telegram.push({ body: JSON.parse(String(init?.body ?? "{}")), method });
    const result = method === "getMe" ? { id: 1, is_bot: true, username: "hashpay_bot" } : true;
    return new Response(JSON.stringify({ ok: true, result }), { status: 200 });
  }));
  mocks.configureBotMiniApp.mockResolvedValue(undefined);
  mocks.ensureDefaultBanner.mockResolvedValue(new Uint8Array());
  mocks.syncMarketRates.mockResolvedValue({});
});

describe("setup", () => {
  it("requires the bot token before touching the instance", async () => {
    const { env, sqlite } = testEnv();
    const response = await setupApp().fetch(setupRequest({ botToken: "wrong", domain: "https://pay.example" }), env);

    expect(response.status).toBe(403);
    expect(telegram).toEqual([]);
    expect(sqlite.prepare("SELECT COUNT(*) AS count FROM configs").get()).toEqual({ count: 0 });
  });

  it("registers the webhook with a header token and returns only a one-time bind link", async () => {
    const { env } = testEnv();
    const response = await setupApp().fetch(setupRequest({ botToken: "test-token", domain: "https://pay.example" }), env);
    const body = await response.json() as Record<string, string>;

    expect(response.status).toBe(200);
    expect(Object.keys(body).sort()).toEqual(["bindUrl", "domain"]);
    expect(body.bindUrl).toMatch(/^https:\/\/t\.me\/hashpay_bot\?start=[A-Za-z0-9]{32}$/);
    const webhook = telegram.find((call) => call.method === "setWebhook")!.body;
    expect(webhook.drop_pending_updates).toBe(true);
    expect(webhook.secret_token).toBe(await config(env, "bot_webhook_token"));
    expect(webhook.url).toBe(`https://pay.example/telegram/webhook/${await config(env, "bot_secret")}`);
    expect(JSON.stringify(body)).not.toContain(String(await config(env, "bot_secret")));
    expect(await config(env, "domain")).toBe("https://pay.example");
  });

  it("keeps the previous webhook secrets when Telegram rejects the registration", async () => {
    const { env } = testEnv();
    await setupApp().fetch(setupRequest({ botToken: "test-token", domain: "https://pay.example" }), env);
    const secret = await config(env, "bot_secret");
    vi.mocked(fetch).mockImplementation(async (url) => String(url).endsWith("/setWebhook")
      ? new Response(JSON.stringify({ description: "bad host", ok: false }), { status: 400 })
      : new Response(JSON.stringify({ ok: true, result: { id: 1, username: "hashpay_bot" } }), { status: 200 }));

    const response = await setupApp().fetch(setupRequest({ botToken: "test-token", domain: "https://other.example" }), env);

    expect(response.status).toBe(400);
    expect(await config(env, "bot_secret")).toBe(secret);
    expect(await config(env, "domain")).toBe("https://pay.example");
  });

  it("binds only the account that opens the bind link, once", async () => {
    const { env } = testEnv();
    const code = await startedSetup(env);

    await expect(bindSetupAdmin(env, message(999, "hello"))).resolves.toBe(false);
    await expect(bindSetupAdmin(env, message(999, "/start wrongcodewrongcodewrongcode12"))).resolves.toBe(false);
    const { ctx, replies } = replyingMessage(123, `/start ${code}`);
    await expect(bindSetupAdmin(env, ctx)).resolves.toBe(true);
    await expect(bindSetupAdmin(env, message(999, `/start ${code}`))).resolves.toBe(false);

    expect(mocks.ensureDefaultBanner).toHaveBeenCalledTimes(1);
    expect(mocks.syncMarketRates).toHaveBeenCalledTimes(1);
    expect(mocks.configureBotMiniApp).toHaveBeenCalledTimes(1);
    expect(await config(env, "currency")).toBe("CNY");
    expect(await config(env, "timeout")).toBe("5");
    expect(await config(env, "admin_id")).toBe("123");
    expect(await config(env, "admin_user")).toBe(JSON.stringify({ firstName: "Admin", id: 123, lastName: "" }));
    expect(await config(env, "setup_bind")).toBeNull();
    expect(replies).toEqual(["🎉", "管理员账户已绑定，请返回页面进入后台。"]);
  });

  it("lets only one of two concurrent bind messages win", async () => {
    const { env } = testEnv();
    const code = await startedSetup(env);

    const results = await Promise.all([
      bindSetupAdmin(env, replyingMessage(123, `/start ${code}`).ctx),
      bindSetupAdmin(env, replyingMessage(456, `/start ${code}`).ctx),
    ]);

    expect(results.filter(Boolean)).toHaveLength(1);
    expect(["123", "456"]).toContain(await config(env, "admin_id"));
  });

  it("rejects setup start after admin_id exists", async () => {
    const { env, sqlite } = testEnv();
    sqlite.prepare("INSERT INTO configs(key, value, updated_at) VALUES('admin_id', '123', 0)").run();

    const response = await setupApp().fetch(setupRequest({ botToken: "test-token", domain: "https://pay.example" }), env);

    expect(response.status).toBe(409);
    expect(telegram).toEqual([]);
  });

  it("does not expose a setup session handoff", async () => {
    const { env } = testEnv();
    const response = await setupApp().fetch(new Request("https://hashpay.test/setup"), env);
    expect(response.status).toBe(404);
  });
});

describe("telegram webhook", () => {
  it("rejects updates without the registered header token", async () => {
    const { env } = testEnv();
    await startedSetup(env);
    const secret = await config(env, "bot_secret");
    const app = webhookApp();

    const missing = await app.fetch(new Request(`https://pay.example/telegram/webhook/${secret}`, { body: "{}", method: "POST" }), env);
    const wrong = await app.fetch(new Request(`https://pay.example/telegram/webhook/${secret}`, {
      body: "{}",
      headers: { "x-telegram-bot-api-secret-token": "nope" },
      method: "POST",
    }), env);

    expect([missing.status, wrong.status]).toEqual([404, 404]);
  });

  it("re-registers instances bound before header tokens, replacing the path secret", async () => {
    const { env, sqlite } = testEnv();
    sqlite.prepare("INSERT INTO configs(key, value, updated_at) VALUES('admin_id', '123', 0), ('domain', 'https://pay.example', 0), ('bot_secret', 'legacy', 0)").run();

    await upgradeWebhook(env);
    await upgradeWebhook(env);

    expect(telegram.filter((call) => call.method === "setWebhook")).toHaveLength(1);
    expect(await config(env, "bot_secret")).not.toBe("legacy");
    expect(await config(env, "bot_webhook_token")).toMatch(/^[A-Za-z0-9]{64}$/);
  });
});

function testEnv() {
  return sqliteEnv({ APP_SECRET: "test-secret", TGBOT_TOKEN: "test-token" });
}

async function config(env: AppEnv, key: string) {
  const row = await env.DB.prepare("SELECT value FROM configs WHERE key = ?").bind(key).first<{ value: string }>();
  return row?.value ?? null;
}

async function startedSetup(env: AppEnv) {
  const response = await setupApp().fetch(setupRequest({ botToken: "test-token", domain: "https://pay.example" }), env);
  const { bindUrl } = await response.json() as { bindUrl: string };
  return new URL(bindUrl).searchParams.get("start")!;
}

function setupRequest(body: Record<string, string>) {
  return new Request("https://hashpay.test/setup", { body: JSON.stringify(body), method: "POST" });
}

function message(id: number, text: string) {
  return replyingMessage(id, text).ctx;
}

function replyingMessage(id: number, text: string) {
  const replies: string[] = [];
  const ctx = {
    from: { first_name: "Admin", id, language_code: "zh" },
    message: { text },
    reply: vi.fn(async (value: string) => {
      replies.push(value);
      return {} as never;
    }),
  } as never;
  return { ctx, replies };
}

function setupApp() {
  const app = new Hono<HonoEnv>();
  app.onError((error, c) => {
    const { body, status } = errorBody(error);
    return c.json(body, status as never);
  });
  app.post("/setup", async (c) => c.json(await startSetup(c, await c.req.json<Record<string, unknown>>())));
  return app;
}

function webhookApp() {
  const app = new Hono<HonoEnv>();
  app.onError((error, c) => {
    const { body, status } = errorBody(error);
    return c.json(body, status as never);
  });
  app.post("/telegram/webhook/:secret", handleTelegramWebhook);
  return app;
}
