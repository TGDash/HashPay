import type { PaymentChannel } from "@/server/payments/channels";
import type { PaymentCheckInput } from "@/server/payments/driver";
import { paymentMatches } from "@/server/payments/match";
import { fetchJson } from "@/server/utils/http";
import { unitAmount } from "@/shared/amount";
import { aptosAddress, aptosPrimaryStore } from "@/shared/aptos";
import { aptosAssets, key } from "@/shared/payments";
import type { TxCandidate } from "@/shared/types/domain";
import type { PaymentSnapshot } from "@/shared/types/domain";

export const aptos = { check, scan };

const endpoint = "https://api.mainnet.aptoslabs.com/v1/graphql";
const depositTypes = ["0x1::fungible_asset::Deposit", "0x1::fungible_asset::DepositEvent"];

async function check(channel: PaymentChannel) {
  const rows = await graphql<{ fungible_asset_activities?: unknown[] }>(`
    query($owner: String!) {
      fungible_asset_activities(where: { owner_address: { _eq: $owner } }, limit: 1) {
        transaction_version
      }
    }
  `, { owner: channel.address });
  if (!Array.isArray(rows.fungible_asset_activities)) throw new Error("Aptos response is invalid");
}

async function scan(input: PaymentCheckInput) {
  const txs = await transactions(input);
  return paymentMatches(input.orders, txs, match, (tx) => ({ time: tx.timestamp, txid: tx.hash }), input.tolerance);
}

async function transactions(input: PaymentCheckInput) {
  const address = String(input.channel?.address ?? input.orders[0]?.snapshot.address ?? "");
  if (!address) return [];
  const assets = Array.from(new Set(input.orders.map((order) => key(order.snapshot.currency)).filter(Boolean)));
  return activities(
    address,
    assets,
    Math.min(...input.orders.map((order) => order.createdAt)),
    Math.max(...input.orders.map((order) => order.expireAt)),
  );
}

async function activities(address: string, assets: string[], createdAt: number, expireAt: number) {
  const contracts = assets.map((asset) => aptosAssets[asset]?.contract).filter((contract): contract is string => Boolean(contract));
  if (!contracts.length) return [];
  const stores = contracts.map((contract) => aptosPrimaryStore(address, contract)).filter(Boolean);
  if (!stores.length) return [];
  const rows = await graphql<{
    fungible_asset_activities?: Array<Record<string, unknown>>;
  }>(`
    query($owner: String!, $assets: [String!], $stores: [String!], $start: timestamp!, $end: timestamp!) {
      fungible_asset_activities(
        where: {
          owner_address: { _eq: $owner }
          asset_type: { _in: $assets }
          storage_id: { _in: $stores }
          transaction_timestamp: { _gte: $start, _lte: $end }
          type: { _in: ["0x1::fungible_asset::Deposit", "0x1::fungible_asset::DepositEvent"] }
          is_transaction_success: { _eq: true }
        }
        order_by: { transaction_timestamp: desc }
        limit: 50
      ) {
        amount
        asset_type
        transaction_timestamp
        transaction_version
        owner_address
        storage_id
        type
      }
    }
  `, {
    assets: contracts,
    end: iso(expireAt),
    owner: address,
    start: iso(createdAt),
    stores,
  });
  return (rows.fungible_asset_activities ?? []).map(tx);
}

function match(snapshot: PaymentSnapshot, tx: TxCandidate, created: number, expire: number) {
  const asset = key(snapshot.currency);
  const token = aptosAssets[asset];
  if (!token) return null;
  const raw = tx.raw as Record<string, unknown>;
  const valid = Boolean(tx.hash)
    && tx.timestamp >= created
    && tx.timestamp <= expire
    && depositTypes.includes(String(raw.type ?? ""))
    && key(tx.currency) === asset
    && contract(tx.raw) === token.contract
    && snapshot.address === tx.to
    // The query already filters on the primary store; checked again so a widened query cannot credit a foreign store.
    && aptosAddress(raw.storage_id) === aptosPrimaryStore(snapshot.address ?? "", token.contract);
  return valid ? tx.amount : null;
}

async function graphql<T>(query: string, variables: Record<string, unknown>) {
  const payload = await fetchJson<{ data?: T; errors?: Array<{ message?: string }> }>(endpoint, {
    body: JSON.stringify({ query, variables }),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
  if (payload.errors?.length || !payload.data) throw new Error(payload.errors?.[0]?.message ?? "Aptos response is invalid");
  return payload.data;
}

function tx(row: Record<string, unknown>) {
  const asset = Object.entries(aptosAssets).find(([, item]) => item.contract === row.asset_type)?.[0] ?? "";
  const token = aptosAssets[asset];
  return {
    amount: unitAmount(row.amount, token?.decimals ?? 0),
    currency: asset,
    hash: String(row.transaction_version ?? ""),
    raw: row,
    timestamp: Math.floor(Date.parse(String(row.transaction_timestamp)) / 1000),
    to: String(row.owner_address ?? ""),
  };
}

function contract(raw: unknown) {
  return String((raw as Record<string, unknown>).asset_type ?? "");
}

function iso(value: number) {
  return new Date(value * 1000).toISOString();
}
