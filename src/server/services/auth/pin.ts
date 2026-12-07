import { getConfig, jsonParseObject, now, one, run } from "@/server/db";
import { AppError } from "@/server/http/api";
import { bytesToHex, hmacSha256, randomBase62 } from "@/server/utils/crypto";
import type { AppEnv, TelegramUser } from "@/server/types/env";

const requestKeyPrefix = "login_request:";
const pinTtlSeconds = 2 * 60;

export interface LoginClient {
  country: string;
  ip: string;
  userAgent: string;
}

interface LoginRequest extends LoginClient {
  approved?: boolean;
  challengeHash: string;
  expiresAt: number;
  user?: TelegramUser;
}

function assertPin(pin: string) {
  if (!/^\d{8}$/.test(pin)) throw new AppError(400, "errors.login_pin_invalid");
}

async function hmacHex(env: AppEnv, value: string) {
  if (!env.APP_SECRET) throw new AppError(500, "errors.app_secret_missing");
  return bytesToHex(await hmacSha256(new TextEncoder().encode(env.APP_SECRET), value));
}

async function requestKey(env: AppEnv, pin: string) {
  return `${requestKeyPrefix}${await hmacHex(env, `login-pin-hash:${pin}`)}`;
}

function challengeHash(env: AppEnv, challenge: string) {
  return hmacHex(env, `login-challenge:${challenge}`);
}

function randomPin() {
  // 4_200_000_000 is the largest multiple of 10^8 below 2^32, so the modulo is unbiased.
  const data = new Uint32Array(1);
  do crypto.getRandomValues(data); while (data[0] >= 4_200_000_000);
  return String(data[0] % 100_000_000).padStart(8, "0");
}

// The server picks the PIN and hands the requesting browser a secret challenge. Only that browser
// can collect the session, so someone who sees the PIN (a shared screen, a forwarded message) can
// neither choose it in advance nor redeem it. The client details are shown to the admin in the bot
// before they approve, which is what lets them refuse a request they did not start.
export async function createLoginRequest(env: AppEnv, client: LoginClient) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const pin = randomPin();
    const challenge = randomBase62(32);
    const expiresAt = now() + pinTtlSeconds;
    const record: LoginRequest = { ...client, challengeHash: await challengeHash(env, challenge), expiresAt };
    const inserted = await run(
      env,
      "INSERT INTO configs(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at WHERE json_extract(configs.value, '$.expiresAt') < ?",
      await requestKey(env, pin),
      JSON.stringify(record),
      now(),
      now(),
    );
    if (inserted.meta.changes) return { challenge, command: `/login ${pin}`, expiresAt, pin };
  }
  throw new AppError(503, "errors.login_pin_busy");
}

export async function findLoginRequest(env: AppEnv, pin: string) {
  assertPin(pin);
  const row = await one<{ value: string }>(
    env,
    "SELECT value FROM configs WHERE key = ? AND json_extract(value, '$.expiresAt') >= ?",
    await requestKey(env, pin),
    now(),
  );
  return row ? jsonParseObject<Partial<LoginRequest>>(row.value, {}) : null;
}

export async function approveLoginRequest(env: AppEnv, pin: string, user: TelegramUser) {
  assertPin(pin);
  const result = await run(
    env,
    "UPDATE configs SET value = json_set(value, '$.approved', json('true'), '$.user', json(?)), updated_at = ? WHERE key = ? AND json_extract(value, '$.expiresAt') >= ? AND json_extract(value, '$.approved') IS NULL",
    JSON.stringify(user),
    now(),
    await requestKey(env, pin),
    now(),
  );
  return result.meta.changes > 0;
}

export async function denyLoginRequest(env: AppEnv, pin: string) {
  assertPin(pin);
  await run(env, "DELETE FROM configs WHERE key = ?", await requestKey(env, pin));
}

// Returns the approving user once, null while the request is still waiting for approval, and
// throws when there is no live request for this PIN and challenge (expired, denied or never issued).
export async function consumeLoginPin(env: AppEnv, pin: string, challenge: string) {
  assertPin(pin);
  const key = await requestKey(env, pin);
  const hash = await challengeHash(env, challenge);
  // Compare and delete in one statement so an approved request issues at most one session.
  const consumed = await one<{ value: string }>(
    env,
    "DELETE FROM configs WHERE key = ? AND json_extract(value, '$.challengeHash') = ? AND json_extract(value, '$.approved') = 1 AND json_extract(value, '$.expiresAt') >= ? RETURNING value",
    key,
    hash,
    now(),
  );
  if (consumed) return jsonParseObject<Partial<LoginRequest>>(consumed.value, {}).user ?? null;
  const pending = await one(
    env,
    "SELECT 1 AS live FROM configs WHERE key = ? AND json_extract(value, '$.challengeHash') = ? AND json_extract(value, '$.expiresAt') >= ?",
    key,
    hash,
    now(),
  );
  if (!pending) throw new AppError(401, "errors.login_challenge_expired");
  return null;
}

export async function purgeLoginRequests(env: AppEnv) {
  await run(
    env,
    "DELETE FROM configs WHERE (key LIKE 'login_request:%' AND json_extract(value, '$.expiresAt') < ?) OR key = 'login_pin'",
    now(),
  );
}

export async function requireInstalledAdmin(env: AppEnv) {
  const adminId = Number(await getConfig(env, "admin_id"));
  if (!adminId) throw new AppError(409, "errors.setup_required");
  return adminId;
}
