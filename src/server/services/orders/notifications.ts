import { getConfig, jsonParseObject, now, one, run } from "@/server/db";
import { AppError } from "@/server/http/api";
import { getOrder, type Order } from "@/server/services/orders/repository";
import { decryptSecret, encryptCallbackEnvelope, encryptSecret, generateRsaKeyPair, signRsaSha256 } from "@/server/utils/crypto";
import { fetchText } from "@/server/utils/http";
import { ezfpContext, ezfpNotification, signedEzfpUrl } from "@/server/services/merchants/ezfp";
import type { AppEnv } from "@/server/types/env";

export async function createNotify(env: AppEnv, orderId: string) {
  const order = await getOrder(env, orderId);
  if (!order.callback) return null;
  const payload = {
    amount: order.amount,
    currency: order.currency,
    merchantNo: order.merchantNo,
    orderId: order.id,
    payment: jsonParseObject(order.payment, {}),
    status: order.status,
  };
  const ts = now();
  const result = await run(env, "INSERT INTO notify(order_id, status, attempts, next_run_at, payload_json, created_at, updated_at) VALUES(?, 'pending', 0, ?, ?, ?, ?)", orderId, ts + 60, JSON.stringify(payload), ts, ts);
  await env.QUEUE_NOTIFY?.send({ notifyId: Number(result.meta.last_row_id) });
  return Number(result.meta.last_row_id);
}

export async function resendNotify(env: AppEnv, orderId: string) {
  const order = await getOrder(env, orderId);
  if (order.status !== "paid") throw new AppError(400, "errors.order_not_paid");
  if (!order.callback) throw new AppError(400, "errors.callback_missing");
  return { notifyId: await createNotify(env, orderId) };
}

export async function deliverNotify(env: AppEnv, notifyId: number) {
  const notify = await one<{
    attempts: number;
    callback: string | null;
    currency: string;
    description: string | null;
    merchant: string;
    merchantNo: string;
    merchantType: string | null;
    orderId: string;
    payload_json: string;
    payment: string;
    authKey: string | null;
  }>(
    env,
    `
      SELECT n.*, o.callback, o.currency, o.description, o.id AS orderId, o.merchant, o.merchant_no AS merchantNo,
        o.payment, m.public_key AS authKey, m.type AS merchantType
      FROM notify n
      JOIN orders o ON o.id = n.order_id
      LEFT JOIN merchants m ON m.id = o.merchant
      WHERE n.id = ? AND n.status IN ('pending', 'retry')
      `,
    notifyId,
  );
  if (!notify) return;
  if (!notify.callback) {
    await run(env, "UPDATE notify SET status = 'done', updated_at = ? WHERE id = ?", now(), notifyId);
    return;
  }
  if (!notify.authKey?.trim()) {
    await recordFailure(env, notifyId, notify.attempts, "Merchant public key is missing");
    return;
  }
  const send = notify.merchantType === "ezfp"
    ? sendEzfp(notify.callback, { currency: notify.currency, description: notify.description, id: notify.orderId, merchantNo: notify.merchantNo, payment: notify.payment }, notify.merchant, notify.authKey)
    : sendEncrypted(env, notifyId, notify.callback, notify.payload_json, notify.merchant, notify.authKey);
  // A delivery resolves to null on success or to the reason it failed.
  const error = await send.catch((failure) => failure instanceof Error ? failure.message : "Notify request failed");
  if (error) {
    await recordFailure(env, notifyId, notify.attempts, error);
    return;
  }
  await run(env, "UPDATE notify SET status = 'done', attempts = attempts + 1, updated_at = ? WHERE id = ?", now(), notifyId);
}

async function sendEzfp(callback: string, order: Pick<Order, "currency" | "description" | "id" | "merchantNo" | "payment">, merchant: string, secret: string) {
  const context = ezfpContext(order.payment);
  if (!context) return "Ezfp order context is missing";
  const { res, text } = await fetchText(signedEzfpUrl(callback, ezfpNotification(order, { id: merchant }, context), secret), { method: "GET", redirect: "manual" });
  if (!res.ok) return `HTTP ${res.status}`;
  return text.trim().toLowerCase() === "success" ? null : `Unexpected response: ${text.trim().slice(0, 200) || "(empty)"}`;
}

const callbackKeyConfig = "callback_signing_key";

// The gateway's own RSA key for signing callbacks, created on first use. Encryption to the merchant's
// public key hides the payload but proves nothing about the sender (anyone holding that public key can
// build a valid envelope), so merchants verify this signature against the gateway public key they pinned.
async function callbackSigningKey(env: AppEnv): Promise<{ privateKeyPem: string; publicKeyPem: string }> {
  const stored = jsonParseObject<{ privateKey?: string; publicKey?: string }>(await getConfig(env, callbackKeyConfig), {});
  if (stored.privateKey && stored.publicKey) {
    return { privateKeyPem: await decryptSecret(env, stored.privateKey), publicKeyPem: stored.publicKey };
  }
  const pair = await generateRsaKeyPair();
  // Two first deliveries may race; whichever key was stored first wins and both use it.
  await run(
    env,
    "INSERT INTO configs(key, value, updated_at) VALUES(?, ?, ?) ON CONFLICT(key) DO NOTHING",
    callbackKeyConfig,
    JSON.stringify({ privateKey: await encryptSecret(env, pair.privateKeyPem), publicKey: pair.publicKeyPem }),
    now(),
  );
  return callbackSigningKey(env);
}

export async function callbackPublicKey(env: AppEnv) {
  return { algorithm: "RSA-SHA256", publicKey: (await callbackSigningKey(env)).publicKeyPem };
}

async function sendEncrypted(env: AppEnv, notifyId: number, callback: string, payload: string, merchant: string, publicKey: string) {
  const timestamp = now();
  const body = JSON.stringify(await encryptCallbackEnvelope(publicKey, JSON.stringify({ payload: jsonParseObject(payload, {}), timestamp })));
  const { privateKeyPem } = await callbackSigningKey(env);
  const { res } = await fetchText(callback, {
    body,
    headers: {
      "content-type": "application/json",
      "x-hashpay-encryption": "RSA-OAEP-256+A256GCM",
      "x-hashpay-merchant": merchant,
      "x-hashpay-notify-id": String(notifyId),
      "x-hashpay-signature": await signRsaSha256(privateKeyPem, `${timestamp}\n${notifyId}\n${body}`),
      "x-hashpay-timestamp": String(timestamp),
    },
    method: "POST",
    redirect: "manual",
  });
  return res.ok ? null : `HTTP ${res.status}`;
}

async function recordFailure(env: AppEnv, notifyId: number, attemptCount: number, error: string) {
  const attempts = attemptCount + 1;
  const failed = attempts >= 8;
  const ts = now();
  await run(env, "UPDATE notify SET status = ?, attempts = ?, next_run_at = ?, last_error = ?, updated_at = ? WHERE id = ?", failed ? "failed" : "retry", attempts, ts + attempts * 60, error, ts, notifyId);
}
