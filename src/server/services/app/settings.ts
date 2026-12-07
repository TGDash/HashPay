import Decimal from "decimal.js";
import { getConfig, getConfigs, now, setConfig, setConfigs } from "@/server/db";
import { AppError } from "@/server/http/api";
import { configureBotMiniApp, refreshBotInfo } from "@/server/services/telegram/api";
import { ceilAmount, type AmountTolerance } from "@/shared/amount";
import { toHttpsSiteUrl } from "@/shared/domain";
import type { AppEnv } from "@/server/types/env";

const defaultFiatPerUSD: Record<string, number> = {
  CNY: 7.2,
  EUR: 0.93,
  GBP: 0.79,
  TWD: 32,
  USD: 1,
};

const defaultAssetUSD: Record<string, number> = {
  BNB: 610,
  ETH: 3200,
  GRAM: 3,
  MATIC: 0.9,
  TRX: 0.12,
  USDC: 1,
  USDT: 1,
};

const cryptoSymbols: Record<string, string> = {
  BNB: "BNBUSDT",
  ETH: "ETHUSDT",
  MATIC: "POLUSDT",
  TRX: "TRXUSDT",
};

const defaultTimeoutMinutes = 5;

const stableAssets = new Set(["USD", "USDC", "USDT"]);
// A volatile asset is not quoted from a price older than this. The compiled-in defaults and a price
// cached while the rate APIs fail can sit far above the market, which lets customers underpay by
// the difference. Prices sync hourly and are retried every five minutes while any is overdue.
const maxAssetRateAgeSeconds = 2 * 3600;
const assetRefreshAfterSeconds = 65 * 60;

export interface SystemSettings {
  currency: string;
  dynamicMatch: boolean;
  fastConfirm: boolean;
  matchMax: number;
  matchMin: number;
  rateAdjust: number;
  timeout: number;
}

export interface MarketRates {
  // Last successful fetch per volatile asset; missing means the price was never fetched.
  assetSyncedAt?: Record<string, number>;
  assetUSD: Record<string, number>;
  fiatPerUSD: Record<string, number>;
  messageKey?: string;
  syncedAt: number;
}

export interface RateContext {
  rates: MarketRates;
  settings: SystemSettings;
}

let memoryRates: { expiresAt: number; snapshot: MarketRates } | null = null;

export async function adminSettings(env: AppEnv) {
  const [settings, config, rates] = await Promise.all([
    systemSettings(env),
    getConfigs(env, ["bot_username", "domain", "title"]),
    currentMarketRates(env),
  ]);
  return {
    ...settings,
    botUsername: config.bot_username || "",
    domain: config.domain || "",
    marketRates: rates,
    title: config.title || "HashPay",
  };
}

export async function rebindBot(env: AppEnv) {
  const bot = await refreshBotInfo(env);
  await configureBotMiniApp(env);
  return { username: bot.username };
}

export async function saveAdminSettings(env: AppEnv, input: Record<string, unknown>) {
  const settings = normalizeSettingsPayload(input);
  const domain = normalizeDomain(input.domain);
  const title = String(input.title ?? "").trim() || "HashPay";
  const [previousDomain, botUsername] = await Promise.all([
    getConfig(env, "domain"),
    getConfig(env, "bot_username"),
  ]);
  await setConfigs(env, {
    currency: settings.currency,
    domain,
    dynamic_match: String(settings.dynamicMatch),
    fast_confirm: String(settings.fastConfirm),
    match_max: String(settings.matchMax),
    match_min: String(settings.matchMin),
    rate_adjust: String(settings.rateAdjust),
    title,
    timeout: String(settings.timeout),
  });
  if (domain !== (previousDomain || "")) await configureBotMiniApp(env);
  return {
    ...settings,
    botUsername: botUsername || "",
    domain,
    marketRates: await currentMarketRates(env),
    title,
  };
}

export async function systemSettings(env: AppEnv): Promise<SystemSettings> {
  const config = await getConfigs(env, ["currency", "dynamic_match", "fast_confirm", "match_max", "match_min", "rate_adjust", "timeout"]);
  return {
    currency: normalizeCurrency(config.currency || "CNY"),
    dynamicMatch: config.dynamic_match === "true",
    fastConfirm: config.fast_confirm === "true",
    matchMax: normalizeMatchBound(config.match_max, 1),
    matchMin: normalizeMatchBound(config.match_min, 0),
    rateAdjust: normalizeRateAdjust(config.rate_adjust),
    timeout: normalizeTimeoutMinutes(config.timeout),
  };
}

export function toleranceOf(settings: Pick<SystemSettings, "dynamicMatch" | "matchMax" | "matchMin">): AmountTolerance | null {
  if (!settings.dynamicMatch) return null;
  return { max: settings.matchMax, min: settings.matchMin };
}

export async function rateContext(env: AppEnv): Promise<RateContext> {
  return { rates: await currentMarketRates(env), settings: await systemSettings(env) };
}

export function marketAmount(amount: number, from: string, to: string, rate: RateContext) {
  return convert(amount, from || rate.settings.currency, to, rate).toNumber();
}

// Order currencies must be convertible, otherwise checkout pricing throws for every option.
export function orderCurrency(value: unknown) {
  const currency = String(value ?? "").trim().toUpperCase();
  if (currency in defaultFiatPerUSD || currency in defaultAssetUSD) return currency;
  throw new AppError(400, "errors.currency_invalid");
}

function volatileAsset(currency: string) {
  return currency in defaultAssetUSD && !stableAssets.has(currency);
}

function assetRateAge(rates: MarketRates, currency: string) {
  return now() - (rates.assetSyncedAt?.[currency] ?? 0);
}

export function ratesNeedRefresh(rates: MarketRates) {
  return Object.keys(defaultAssetUSD).some((asset) => volatileAsset(asset) && assetRateAge(rates, asset) > assetRefreshAfterSeconds);
}

export function payAmount(amount: number, from: string, to: string, rate: RateContext) {
  const source = (from || rate.settings.currency).trim().toUpperCase();
  const target = to.trim().toUpperCase();
  if (source !== target) {
    for (const currency of [source, target]) {
      if (volatileAsset(currency) && assetRateAge(rate.rates, currency) > maxAssetRateAgeSeconds) {
        throw new AppError(503, "errors.rate_stale", { asset: currency });
      }
    }
  }
  const adjusted = convert(amount, from || rate.settings.currency, to, rate)
    .div(new Decimal(1).plus(new Decimal(rate.settings.rateAdjust).div(100)));
  return ceilAmount(adjusted);
}

export function normalizeSettingsPayload(input: Record<string, unknown>) {
  const matchMin = normalizeMatchBound(input.matchMin, 0);
  const matchMax = normalizeMatchBound(input.matchMax, 1);
  return {
    currency: normalizeCurrency(String(input.currency ?? "CNY")),
    dynamicMatch: input.dynamicMatch === true || input.dynamicMatch === "true",
    fastConfirm: input.fastConfirm === true || input.fastConfirm === "true",
    matchMax,
    matchMin,
    rateAdjust: normalizeRateAdjust(input.rateAdjust),
    timeout: normalizeTimeoutMinutes(input.timeout),
  };
}

function normalizeCurrency(value: string) {
  const upper = value.trim().toUpperCase();
  return ["CNY", "USD", "EUR", "GBP", "TWD"].includes(upper) ? upper : "CNY";
}

function normalizeRateAdjust(value: unknown) {
  const parsed = Number(value ?? 0);
  if (!Number.isFinite(parsed)) return 0;
  return Math.min(Math.max(parsed, -99), 200);
}

function normalizeMatchBound(value: unknown, fallback: number) {
  if (value == null || (typeof value === "string" && !value.trim())) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  const rounded = Math.round(parsed * 1e8) / 1e8;
  return Math.min(Math.max(rounded, 0), 1_000_000);
}

function normalizeTimeoutMinutes(value: unknown) {
  if (value == null || (typeof value === "string" && !value.trim())) return defaultTimeoutMinutes;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return defaultTimeoutMinutes;
  return Math.min(Math.max(Math.round(parsed), 1), 30);
}

export function normalizeDomain(value: unknown) {
  try {
    return toHttpsSiteUrl(value);
  } catch {
    throw new AppError(400, "errors.domain_invalid");
  }
}

export async function currentMarketRates(env: AppEnv): Promise<MarketRates> {
  const nowMs = Date.now();
  if (memoryRates && memoryRates.expiresAt > nowMs) return memoryRates.snapshot;
  const cached = parseMarketRates(await getConfig(env, "market_rates"));
  memoryRates = { expiresAt: nowMs + 60_000, snapshot: cached };
  return cached;
}

export async function syncMarketRates(env: AppEnv): Promise<MarketRates> {
  const cached = await getConfig(env, "market_rates");
  const current = parseMarketRates(cached);
  const out = defaultMarketRates();
  try {
    out.fiatPerUSD = await fetchFiatRates();
    out.syncedAt = now();
  } catch {
    out.fiatPerUSD = current.fiatPerUSD;
    out.messageKey = "settings.rate_error_fiat";
    out.syncedAt = current.syncedAt;
  }
  // Each price is kept or replaced on its own, with its own timestamp, so one missing ticker or one
  // failing API does not discard the prices that did arrive.
  const crypto = await fetchCryptoRates();
  const fetched = Object.keys(crypto.rates);
  const ts = now();
  out.assetUSD = { ...current.assetUSD, ...crypto.rates };
  out.assetSyncedAt = { ...current.assetSyncedAt, ...Object.fromEntries(fetched.filter(volatileAsset).map((asset) => [asset, ts])) };
  if (crypto.failed.length) out.messageKey = out.messageKey ?? "settings.rate_error_crypto";
  out.syncedAt = out.syncedAt || (fetched.length ? ts : current.syncedAt);
  await setConfig(env, "market_rates", JSON.stringify(out));
  memoryRates = { expiresAt: Date.now() + 60_000, snapshot: out };
  return out;
}

function defaultMarketRates(): MarketRates {
  return {
    assetUSD: { ...defaultAssetUSD },
    fiatPerUSD: { ...defaultFiatPerUSD },
    syncedAt: 0,
  };
}

function parseMarketRates(value: string | null) {
  if (!value) return defaultMarketRates();
  try {
    const parsed = JSON.parse(value) as Partial<MarketRates>;
    if (!parsed || typeof parsed !== "object") return defaultMarketRates();
    return {
      assetSyncedAt: { ...(parsed.assetSyncedAt ?? {}) },
      assetUSD: { ...defaultAssetUSD, ...(parsed.assetUSD ?? {}) },
      fiatPerUSD: { ...defaultFiatPerUSD, ...(parsed.fiatPerUSD ?? {}) },
      messageKey: parsed.messageKey,
      syncedAt: Number(parsed.syncedAt) || 0,
    };
  } catch {
    return defaultMarketRates();
  }
}

async function fetchFiatRates() {
  const response = await fetch("https://open.er-api.com/v6/latest/USD", {
    signal: AbortSignal.timeout(5000),
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`fiat rates status ${response.status}`);
  const payload = await response.json<{
    rates?: Record<string, number>;
    result?: string;
  }>();
  if (payload.result !== "success" || !payload.rates) throw new Error("fiat rates unavailable");
  const rates = { ...defaultFiatPerUSD };
  for (const currency of Object.keys(defaultFiatPerUSD)) {
    if (currency === "USD") rates.USD = 1;
    else if (payload.rates[currency] > 0) rates[currency] = payload.rates[currency];
  }
  return rates;
}

async function fetchCryptoRates() {
  const signal = AbortSignal.timeout(5000);
  const results = await Promise.allSettled([fetchBybitRates(signal), fetchTonRate(signal)]);
  const rates: Record<string, number> = {};
  for (const result of results) if (result.status === "fulfilled") Object.assign(rates, result.value);
  const failed = Object.keys(defaultAssetUSD).filter((asset) => volatileAsset(asset) && !(rates[asset] > 0));
  return { failed, rates };
}

async function fetchBybitRates(signal: AbortSignal) {
  const response = await fetch("https://api.bybit.com/v5/market/tickers?category=spot", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`crypto rates status ${response.status}`);
  const bybit = await response.json<{
    result?: { list?: Array<{ lastPrice?: string; symbol?: string }> };
    retCode?: number;
  }>();
  if (bybit.retCode !== 0 || !bybit.result?.list) throw new Error("crypto rates unavailable");
  const prices = new Map(bybit.result.list.map((ticker) => [ticker.symbol, Number(ticker.lastPrice)]));
  const rates: Record<string, number> = {};
  for (const [asset, symbol] of Object.entries(cryptoSymbols)) {
    const price = Number(prices.get(symbol));
    if (Number.isFinite(price) && price > 0) rates[asset] = price;
  }
  return rates;
}

async function fetchTonRate(signal: AbortSignal) {
  const response = await fetch("https://api.coinbase.com/v2/exchange-rates?currency=TON", {
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`TON rate status ${response.status}`);
  const ton = await response.json<{ data?: { rates?: { USD?: string } } }>();
  const price = Number(ton.data?.rates?.USD);
  return Number.isFinite(price) && price > 0 ? { GRAM: price } : {};
}

function convert(amount: number, from: string, to: string, rate: RateContext) {
  const source = from.trim().toUpperCase();
  const target = to.trim().toUpperCase();
  if (source === target) return new Decimal(amount);
  return new Decimal(amount).mul(usd(rate.rates, source)).div(usd(rate.rates, target));
}

function usd(snapshot: MarketRates, currency: string) {
  if (currency === "USD") return new Decimal(1);
  if (snapshot.assetUSD[currency] > 0) return new Decimal(snapshot.assetUSD[currency]);
  return new Decimal(1).div(snapshot.fiatPerUSD[currency]);
}
