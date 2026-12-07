import { getConfig } from "@/server/db";
import { AppError } from "@/server/http/api";
import { normalizeDomain } from "@/server/services/app/settings";
import { startTelegramSetup } from "@/server/services/telegram/setup";
import { timingSafeEqualString } from "@/server/utils/crypto";
import type { Context } from "hono";
import type { HonoEnv } from "@/server/types/env";

// Setup runs before any admin exists, so the caller has to prove it deployed this instance.
// The bot token is that proof: the deployer configured it, and whoever holds it controls the bot anyway.
export async function startSetup(c: Context<HonoEnv>, input: Record<string, unknown>) {
  if (!c.env.TGBOT_TOKEN) throw new AppError(500, "errors.bot_token_missing");
  if (await getConfig(c.env, "admin_id")) throw new AppError(409, "errors.setup_initialized");
  if (!timingSafeEqualString(c.env.TGBOT_TOKEN, String(input.botToken ?? "").trim())) {
    throw new AppError(403, "errors.setup_token_invalid");
  }
  const domain = normalizeDomain(input.domain);
  const setup = await startTelegramSetup(c.env, domain);
  return { domain, ...setup };
}
