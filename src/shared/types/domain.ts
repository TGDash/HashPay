export type OrderStatus = "pending" | "paid" | "expired" | "invalid";
export type NotifyStatus = "pending" | "done" | "retry" | "failed";

export interface PaymentSnapshot {
  address?: string;
  amount: number;
  // When this amount was handed out; transfers made before it cannot belong to this order.
  assignedAt?: number;
  currency: string;
  driver: string;
  out_id?: string;
  tx?: PaymentTxEvidence;
  url?: string;
}

export interface PaymentTxEvidence {
  amount?: number;
  confirmedBy: "system" | "admin";
  timestamp: number;
  txid?: string;
}

export interface TxCandidate {
  amount: number;
  currency: string;
  from?: string;
  hash: string;
  raw: unknown;
  timestamp: number;
  to?: string;
}
