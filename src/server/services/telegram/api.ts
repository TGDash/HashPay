import { getConfig, getConfigs, setConfig, setConfigs } from "@/server/db";
import { AppError } from "@/server/http/api";
import { randomBase62 } from "@/server/utils/crypto";
import { fetchText, reason } from "@/server/utils/http";
import { ceilAmount } from "@/shared/amount";
import type { Locale } from "@/shared/i18n";
import type { AppEnv } from "@/server/types/env";

export function botToken(env: AppEnv) {
  if (!env.TGBOT_TOKEN) throw new AppError(500, "errors.bot_token_missing");
  return env.TGBOT_TOKEN;
}

// Messages are sent with parse_mode HTML, so every interpolated value goes through this.
export function telegramHtml(value: unknown) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

export function telegramAmount(amount: number) {
  return ceilAmount(amount).toLocaleString("en-US", { maximumFractionDigits: 2, minimumFractionDigits: 0 });
}

export function telegramTime(timestamp: number, locale: Locale) {
  return new Date(timestamp * 1000).toLocaleString(locale, {
    day: "2-digit",
    hour: "2-digit",
    hour12: false,
    minute: "2-digit",
    month: "2-digit",
    second: "2-digit",
    timeZone: "Asia/Shanghai",
    year: "numeric",
  }).replaceAll("/", "-");
}

export async function sendTelegramMessage(env: AppEnv, chatId: number, text: string, replyMarkup?: Record<string, unknown>) {
  await call(env, "sendMessage", {
    chat_id: chatId,
    link_preview_options: { is_disabled: true },
    parse_mode: "HTML",
    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    text,
  });
}

export async function sendTelegramImage(env: AppEnv, chatId: number, image: ArrayBuffer) {
  const file = new File([image], "payment.jpg", { type: "image/jpeg" });
  const body = new FormData();
  body.set("chat_id", String(chatId));
  body.set("photo", file);
  try {
    await call(env, "sendPhoto", body);
  } catch {
    body.delete("photo");
    body.set("document", file);
    await call(env, "sendDocument", body);
  }
}

export async function getBotInfo(env: AppEnv) {
  try {
    const bot = await call<{ username?: string }>(env, "getMe");
    if (!bot.username) throw new Error("Telegram bot username is missing");
    return { ...bot, username: bot.username };
  } catch {
    throw new AppError(500, "errors.bot_token_invalid");
  }
}

export async function refreshBotInfo(env: AppEnv) {
  const bot = await getBotInfo(env);
  await setConfig(env, "bot_username", bot.username);
  return bot;
}

const webhookUpdates = ["message", "callback_query", "inline_query", "chosen_inline_result"];

// Every registration draws a new path secret and a new header token. A value that leaked once
// (a log line, a host the domain used to point at) stops working the next time the webhook is
// set, and Telegram's secret_token header means the path alone no longer authenticates updates.
// Both are stored only after Telegram accepted them, so a failed call leaves the working pair.
export async function setupWebhook(env: AppEnv, domain: string, options: { dropPending?: boolean } = {}) {
  const secret = randomBase62(32);
  const token = randomBase62(64);
  const url = `${domain.replace(/\/$/, "")}/telegram/webhook/${secret}`;
  try {
    await call(env, "setWebhook", {
      allowed_updates: webhookUpdates,
      ...(options.dropPending ? { drop_pending_updates: true } : {}),
      secret_token: token,
      url,
    });
  } catch {
    throw new AppError(400, "errors.webhook_setup_failed");
  }
  await setConfigs(env, { bot_secret: secret, bot_webhook_token: token });
}

// Instances bound before header tokens existed re-register once; this also replaces their path secret.
export async function upgradeWebhook(env: AppEnv) {
  if (!env.TGBOT_TOKEN) return;
  const config = await getConfigs(env, ["admin_id", "bot_webhook_token", "domain"]);
  if (!config.admin_id || !config.domain || config.bot_webhook_token) return;
  await setupWebhook(env, config.domain);
}

export async function configureBotMiniApp(env: AppEnv) {
  const domain = await getConfig(env, "domain");
  if (!domain) throw new AppError(400, "errors.domain_missing");
  const url = `${domain.replace(/\/$/, "")}/admin`;
  try {
    await call(env, "setChatMenuButton", {
      menu_button: {
        text: "HashPay",
        type: "web_app",
        web_app: { url },
      },
    });
  } catch {
    throw new AppError(400, "errors.miniapp_setup_failed");
  }
  await setupWebhook(env, domain);
}

async function call<T = unknown>(env: AppEnv, method: string, body: Record<string, unknown> | FormData = {}) {
  const url = `https://api.telegram.org/bot${botToken(env)}/${method}`;
  const { res, text } = await fetchText(url, {
    body: body instanceof FormData ? body : JSON.stringify(body),
    headers: body instanceof FormData ? undefined : { "content-type": "application/json" },
    method: "POST",
  });
  let payload: { description?: string; ok?: boolean; result?: T };
  try {
    payload = JSON.parse(text || "{}") as typeof payload;
  } catch {
    throw new Error(`Telegram ${method} returned invalid JSON: ${reason(text)}`);
  }
  if (!res.ok || !payload.ok) throw new Error(payload.description || `Telegram ${method} failed: HTTP ${res.status}`);
  return payload.result as T;
}
