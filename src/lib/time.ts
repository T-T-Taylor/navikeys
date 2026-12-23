export function nowMs(): number {
  return Date.now();
}

export function formatUsd(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

export function formatBpsPercent(bps: number): string {
  const percent = (bps / 100)
    .toFixed(3)
    .replace(/0+$/, '')
    .replace(/\.$/, '');
  return `${percent}%`;
}

export function formatNav(sats: number): string {
  const value = BigInt(Math.max(0, Math.trunc(sats)));
  const whole = value / 100_000_000n;
  const fraction = (value % 100_000_000n)
    .toString()
    .padStart(8, '0')
    .replace(/0+$/, '');
  return fraction.length > 0 ? `${whole}.${fraction}` : `${whole}`;
}

export function formatUtc(ms: number): string {
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, ' UTC');
}

export function formatDuration(ms: number): string {
  if (ms <= 0) return 'expired';
  const totalMinutes = Math.ceil(ms / 60_000);
  if (totalMinutes < 60) return `${totalMinutes} min`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

export function dayMs(days: number): number {
  return days * 24 * 60 * 60 * 1000;
}
