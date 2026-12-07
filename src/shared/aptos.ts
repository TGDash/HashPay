import { sha3_256 } from "@noble/hashes/sha3.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";

export function aptosAddress(value: unknown) {
  const hex = String(value ?? "").trim().toLowerCase().replace(/^0x/, "");
  if (!/^[0-9a-f]{1,64}$/.test(hex)) return "";
  return `0x${hex.padStart(64, "0")}`;
}

// Address of the primary fungible store that `owner` holds for the asset `metadata`, as derived by
// object::create_user_derived_object_address: sha3_256(owner || metadata || 0xFC).
// Wallets and exchanges deposit into this store. Anyone can create a further store whose nominal
// owner is an arbitrary address and keep the right to withdraw from it, and the indexer reports
// deposits into such a store with that owner_address, so only the primary store counts as paid.
export function aptosPrimaryStore(owner: string, metadata: string) {
  const ownerAddress = aptosAddress(owner);
  const metadataAddress = aptosAddress(metadata);
  if (!ownerAddress || !metadataAddress) return "";
  const bytes = new Uint8Array(65);
  bytes.set(hexToBytes(ownerAddress.slice(2)), 0);
  bytes.set(hexToBytes(metadataAddress.slice(2)), 32);
  bytes[64] = 0xfc;
  return `0x${bytesToHex(sha3_256(bytes))}`;
}
