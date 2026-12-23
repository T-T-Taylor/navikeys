import { randomBytes } from 'node:crypto';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase, unpadded base32. URL-safe and easy to read aloud. */
export function randomId(bytes = 16): string {
  const buf = randomBytes(bytes);
  let bits = 0;
  let value = 0;
  let out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

export function randomHex(bytes = 32): string {
  return randomBytes(bytes).toString('hex');
}

export function isInvoiceId(value: string): boolean {
  return /^[a-z2-7]{26}$/.test(value);
}

export function isCustomerRef(value: string): boolean {
  return /^[a-z2-7]{20}$/.test(value);
}
