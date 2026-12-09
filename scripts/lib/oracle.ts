import { parseExactJson } from '../../src/common/json.js';

/** Event amounts carry up to 8 fractional digits, configured rates up to 10. */
const AMOUNT_SCALE = 8;
const RATE_SCALE = 10;

function toScaled(value: string, scale: number): bigint {
  const [whole = '0', frac = ''] = value.split('.');
  if (frac.length > scale) throw new Error(`more than ${scale} fractional digits: ${value}`);
  return BigInt(whole) * 10n ** BigInt(scale) + BigInt(frac.padEnd(scale, '0'));
}

/** Independent re-implementation of the scoring rule: floor((win - stake) * rate), never negative. Pure bigint, no floats. */
export function expectedPoints(stake: string, win: string, rate: string): number {
  const net = toScaled(win, AMOUNT_SCALE) - toScaled(stake, AMOUNT_SCALE);
  if (net <= 0n) return 0;
  return Number((net * toScaled(rate, RATE_SCALE)) / 10n ** BigInt(AMOUNT_SCALE + RATE_SCALE));
}

export function formatCents(cents: number): string {
  return `${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`;
}

/** Rates keep their source text, as in the service config: String(0.0000000001) would give 1e-10. */
export function parseRates(raw: string): Map<string, string> {
  const parsed = parseExactJson(raw) as Record<string, number | string>;
  return new Map(Object.entries(parsed).map(([code, rate]) => [code, String(rate)]));
}
