import { ed25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { base58 } from "@scure/base";

const associatedTokenProgram = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
// The classic SPL Token program owns the USDT and USDC mints that HashPay accepts.
export const splTokenProgram = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";

function publicKey(value: string) {
  const bytes = base58.decode(value);
  if (bytes.length !== 32) throw new Error(`Solana address is invalid: ${value}`);
  return bytes;
}

function onCurve(bytes: Uint8Array) {
  try {
    ed25519.Point.fromBytes(bytes);
    return true;
  } catch {
    return false;
  }
}

// The owner's associated token account for `mint` (findProgramAddress over owner, token program and
// mint under the Associated Token Account program). Wallets send SPL tokens to this account.
// Anyone can open further token accounts for an arbitrary owner, so scanning every account the owner
// has would let outsiders grow each scan without limit.
export function solanaTokenAccount(owner: string, mint: string, tokenProgram = splTokenProgram) {
  const seeds = [publicKey(owner), publicKey(tokenProgram), publicKey(mint)];
  const suffix = [publicKey(associatedTokenProgram), new TextEncoder().encode("ProgramDerivedAddress")];
  for (let bump = 255; bump >= 0; bump -= 1) {
    const parts = [...seeds, Uint8Array.of(bump), ...suffix];
    const input = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
    let offset = 0;
    for (const part of parts) {
      input.set(part, offset);
      offset += part.length;
    }
    const address = sha256(input);
    if (!onCurve(address)) return base58.encode(address);
  }
  throw new Error("Solana token account cannot be derived");
}
