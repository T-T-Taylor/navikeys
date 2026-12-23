export type InvoiceStatus =
  | 'AWAITING'
  | 'PARTIAL'
  | 'CONFIRMING'
  | 'PAID'
  | 'ISSUING'
  | 'READY'
  | 'REVEALED'
  | 'UNCLAIMED'
  | 'EXPIRED'
  | 'UNDERPAID'
  | 'FAILED'
  | 'REVOKED'
  | 'APPLIED';

export type InvoiceKind = 'purchase' | 'topup';

export type ApiKeyStatus =
  | 'ACTIVE'
  | 'EXHAUSTED'
  | 'EXPIRED'
  | 'REVOKED'
  | 'UNCLAIMED';

export const OPEN_INVOICE_STATUSES: InvoiceStatus[] = [
  'AWAITING',
  'PARTIAL',
  'CONFIRMING',
  'PAID',
  'ISSUING',
];

export const PENDING_PAYMENT_STATUSES: InvoiceStatus[] = [
  'AWAITING',
  'PARTIAL',
  'CONFIRMING',
];

export interface InvoiceRow {
  id: string;
  customer_ref: string;
  usd_cents: number;
  nav_sats: number;
  nav_usd_rate: number;
  buffer_bps: number;
  tax_bps: number;
  kind: InvoiceKind;
  target_api_key_id: string | null;
  subaddress_account: number;
  subaddress_index: number;
  address: string;
  status: InvoiceStatus;
  received_sats: number;
  confirmations: number;
  quote_expires_at: number;
  payment_deadline: number;
  created_at: number;
  updated_at: number;
  paid_at: number | null;
  revealed_at: number | null;
  issue_attempts: number;
  issue_next_at: number;
  last_error: string | null;
  reissue_count: number;
}

export interface PaymentRow {
  output_hash: string;
  invoice_id: string;
  tx_hash: string;
  amount_sats: number;
  block_height: number | null;
  confirmations: number;
  seen_at: number;
  block_time: number | null;
  confirmed_at: number | null;
  orphaned_at: number | null;
}

export interface ApiKeyRow {
  id: string;
  invoice_id: string;
  venice_key_id: string;
  description: string;
  usd_cap_cents: number;
  key_prefix: string;
  secret_ciphertext: string | null;
  secret_iv: string | null;
  secret_tag: string | null;
  status: ApiKeyStatus;
  usage_usd: number;
  last_synced_at: number | null;
  expires_at: number;
  created_at: number;
  revealed_at: number | null;
  revoked_at: number | null;
}

export interface PriceQuoteRow {
  id: number;
  source: string;
  nav_usd: number;
  fetched_at: number;
}

export interface BlockRow {
  height: number;
  hash: string;
  seen_at: number;
}

export interface PublicInvoiceStatus {
  id: string;
  kind: InvoiceKind;
  status:
    | 'awaiting_payment'
    | 'partial'
    | 'confirming'
    | 'issuing'
    | 'ready'
    | 'revealed'
    | 'unclaimed'
    | 'expired'
    | 'underpaid'
    | 'failed'
    | 'revoked'
    | 'applied';
  amountUsd: string;
  amountNav: string;
  requiredSats: string;
  receivedSats: string;
  confirmations: number;
  requiredConfirmations: number;
  keyReady: boolean;
  address: string;
  paymentDeadline: number;
  createdAt: number;
}

export function publicInvoiceStatus(status: InvoiceStatus): PublicInvoiceStatus['status'] {
  switch (status) {
    case 'AWAITING':
      return 'awaiting_payment';
    case 'PARTIAL':
      return 'partial';
    case 'CONFIRMING':
      return 'confirming';
    case 'PAID':
    case 'ISSUING':
      return 'issuing';
    case 'READY':
      return 'ready';
    case 'REVEALED':
      return 'revealed';
    case 'UNCLAIMED':
      return 'unclaimed';
    case 'EXPIRED':
      return 'expired';
    case 'UNDERPAID':
      return 'underpaid';
    case 'FAILED':
      return 'failed';
    case 'REVOKED':
      return 'revoked';
    case 'APPLIED':
      return 'applied';
  }
}
