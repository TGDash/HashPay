import type { Context } from "grammy";
import { getConfig, now, one, run, setConfigs } from "@/server/db";
import { syncMarketRates } from "@/server/services/app/settings";
import { ensureDefaultBanner } from "@/server/services/images/banner";
import { configureBotMiniApp, refreshBotInfo, setupWebhook } from "@/server/services/telegram/api";
import { bytesToHex, randomBase62 } from "@/server/utils/crypto";
import { normalizeLocale, t } from "@/shared/i18n";
import type { AppEnv } from "@/server/types/env";

const bindCodeTtlSeconds = 30 * 60;
const bindCommand = /^\/start(?:@\w+)?\s+([A-Za-z0-9]{32})$/;

async function bindCodeHash(code: string) {
  return bytesToHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`setup-bind:${code}`)));
}

// Only a caller that proved it holds the bot token gets here (see startSetup). The admin is bound
// by a one-time code delivered through the bot's deep link, never by "first message wins".
export async function startTelegramSetup(env: AppEnv, domain: string) {
  const bot = await refreshBotInfo(env);
  await setupWebhook(env, domain, { dropPending: true });
  const code = randomBase62(32);
  await setConfigs(env, {
    domain,
    setup_bind: JSON.stringify({ codeHash: await bindCodeHash(code), expiresAt: now() + bindCodeTtlSeconds }),
  });
  return { bindUrl: `https://t.me/${bot.username}?start=${code}` };
}

export async function bindSetupAdmin(env: AppEnv, ctx: Context) {
  if (await getConfig(env, "admin_id")) return false;
  const user = ctx.from;
  const code = bindCommand.exec(ctx.message?.text?.trim() ?? "")?.[1];
  if (!user?.id || !code) return false;
  // Consume the code and claim admin_id before any slow external call, each in one statement,
  // so two concurrent messages cannot both pass the check and the code works exactly once.
  const consumed = await one(
    env,
    "DELETE FROM configs WHERE key = 'setup_bind' AND json_extract(value, '$.codeHash') = ? AND json_extract(value, '$.expiresAt') >= ? RETURNING key",
    await bindCodeHash(code),
    now(),
  );
  if (!consumed) return false;
  const claimed = await run(
    env,
    "INSERT INTO configs(key, value, updated_at) VALUES('admin_id', ?, ?) ON CONFLICT(key) DO NOTHING",
    String(user.id),
    now(),
  );
  if (!claimed.meta.changes) return false;
  await setConfigs(env, {
    admin_user: JSON.stringify({
      firstName: user.first_name || "",
      id: user.id,
      lastName: user.last_name || "",
    }),
    currency: "CNY",
    dynamic_match: "false",
    fast_confirm: "false",
    match_max: "1",
    match_min: "0",
    rate_adjust: "0",
    timeout: "5",
  });
  // The admin is bound now; a failure below is repaired by the cron rate sync or "rebind bot".
  for (const [name, task] of [
    ["banner", () => ensureDefaultBanner(env)],
    ["rates", () => syncMarketRates(env)],
    ["miniapp", () => configureBotMiniApp(env)],
  ] as const) {
    await task().catch((error) => console.error(`setup:${name}_failed`, error));
  }
  const locale = normalizeLocale(user.language_code);
  await ctx.reply("🎉");
  await ctx.reply(t(locale, "setup.admin_bound"));
  return true;
}
