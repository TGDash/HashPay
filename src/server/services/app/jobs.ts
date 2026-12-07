import { all, now, run } from "@/server/db";
import { migrateD1 } from "@/server/db/migrations";
import { checkChannels } from "@/server/payments/channels";
import { checkPendingPayments } from "@/server/services/orders/checkout";
import { deliverNotify } from "@/server/services/orders/notifications";
import { currentMarketRates, ratesNeedRefresh, syncMarketRates } from "@/server/services/app/settings";
import { upgradeWebhook } from "@/server/services/telegram/api";
import { purgeLoginRequests } from "@/server/services/auth/pin";
import type { AppEnv } from "@/server/types/env";

const isTopOfHour = (time: Date) => time.getUTCMinutes() === 0;
const isFiveMinuteMark = (time: Date) => time.getUTCMinutes() % 5 === 0;

export async function runJobs(env: AppEnv, time = new Date()) {
  await migrateD1(env);
  // Hourly, and every five minutes while a price is overdue, so a failed refresh is retried soon.
  if (isTopOfHour(time) || (isFiveMinuteMark(time) && ratesNeedRefresh(await currentMarketRates(env)))) {
    await syncMarketRates(env).catch(() => undefined);
  }
  await upgradeWebhook(env).catch((error) => console.error("jobs:webhook_upgrade_failed", error));
  await purgeLoginRequests(env).catch((error) => console.error("jobs:login_purge_failed", error));
  const ts = now();
  await run(env, "UPDATE orders SET status = 'expired', updated_at = ? WHERE status = 'pending' AND expire_at < ?", ts, ts);
  // Each stage is isolated: a channel that cannot be checked must not stall payment detection,
  // and neither may stall the retry of merchant callbacks.
  await checkChannels(env, "error").catch((error) => console.error("jobs:check_channels_failed", error));
  await checkPendingPayments(env).catch((error) => console.error("jobs:check_payments_failed", error));
  const due = await all<{ id: number }>(env, "SELECT id FROM notify WHERE status IN ('pending', 'retry') AND next_run_at <= ? ORDER BY next_run_at ASC LIMIT 20", ts);
  if (due.length) await env.QUEUE_NOTIFY?.sendBatch(due.map((row) => ({ body: { notifyId: row.id } })));
}

export async function handleNotifyQueue(batch: MessageBatch<unknown>, env: AppEnv) {
  await migrateD1(env);
  for (const message of batch.messages) {
    const notifyId = Number((message.body as { notifyId?: unknown } | undefined)?.notifyId);
    if (Number.isFinite(notifyId)) await deliverNotify(env, notifyId).catch(() => undefined);
    message.ack();
  }
}
